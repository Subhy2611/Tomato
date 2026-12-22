
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";

import { prisma } from "../../database/prisma";
import type { CreateOrderInput } from "./order.schemas";

export class OrderServiceError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
  ) {
    super(message);
    this.name = "OrderServiceError";
  }
}

export interface CreateOrderResult {
  id: string;
  status: "PLACED";
  total: string;
}

function calculateTotal(items: CreateOrderInput["items"]) {
  // Convert prices to paise to avoid floating-point money calculations.
  const totalPaise = items.reduce((total, item) => {
    const pricePaise = Math.round(item.unitPrice * 100);

    if (
      !Number.isSafeInteger(pricePaise) ||
      Math.abs(item.unitPrice * 100 - pricePaise) > 1e-8
    ) {
      throw new OrderServiceError(
        "Invalid item price precision",
        400,
      );
    }

    return total + pricePaise * item.quantity;
  }, 0);

  // Order.total is Decimal(10, 2).
  if (
    !Number.isSafeInteger(totalPaise) ||
    totalPaise <= 0 ||
    totalPaise > 9_999_999_999
  ) {
    throw new OrderServiceError(
      "Order total is outside the supported range",
      400,
    );
  }

  return {
    totalPaise,
    total: new Prisma.Decimal(totalPaise).dividedBy(100),
  };
}

function hashRequest(input: CreateOrderInput): string {
  const canonicalPayload = JSON.stringify({
    restaurantId: input.restaurantId,
    deliveryLat: input.deliveryLat,
    deliveryLng: input.deliveryLng,
    items: input.items.map((item) => ({
      name: item.name,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
    })),
  });

  return createHash("sha256")
    .update(canonicalPayload)
    .digest("hex");
}

function formatResult(
  id: string,
  total: Prisma.Decimal,
): CreateOrderResult {
  return {
    id,
    status: "PLACED",
    total: total.toFixed(2),
  };
}

function validateStoredResponse(
  response: Prisma.JsonValue,
): CreateOrderResult {
  if (
    typeof response !== "object" ||
    response === null ||
    Array.isArray(response) ||
    !("id" in response) ||
    typeof response.id !== "string" ||
    !("status" in response) ||
    response.status !== "PLACED" ||
    !("total" in response) ||
    typeof response.total !== "string" ||
    !/^\d+\.\d{2}$/.test(response.total)
  ) {
    throw new OrderServiceError(
      "Stored idempotency response is invalid",
      500,
    );
  }

  return {
    id: response.id,
    status: "PLACED",
    total: response.total,
  };
}

export async function createOrder(
  customerId: string,
  idempotencyKey: string,
  input: CreateOrderInput,
): Promise<CreateOrderResult> {
  if (
    !idempotencyKey ||
    idempotencyKey.length > 128 ||
    idempotencyKey.trim() !== idempotencyKey
  ) {
    throw new OrderServiceError(
      "Invalid Idempotency-Key",
      400,
    );
  }

  const scope = `create-order:${customerId}`;
  const requestHash = hashRequest(input);
  const { total } = calculateTotal(input.items);

  try {
    return await prisma.$transaction(
      async (tx) => {
        // Reserve the key inside the same transaction as order creation.
        await tx.idempotencyRecord.create({
          data: {
            scope,
            key: idempotencyKey,
            requestHash,
          },
        });

        const restaurant = await tx.restaurant.findUnique({
          where: {
            id: input.restaurantId,
          },
          select: {
            id: true,
            isActive: true,
          },
        });

        if (!restaurant || !restaurant.isActive) {
          throw new OrderServiceError(
            "Restaurant not found or inactive",
            404,
          );
        }

        const order = await tx.order.create({
          data: {
            customerId,
            restaurantId: input.restaurantId,
            deliveryLat: input.deliveryLat,
            deliveryLng: input.deliveryLng,
            status: "PLACED",
            total,
            currency: "INR",

            items: {
              create: input.items.map((item) => ({
                name: item.name,
                quantity: item.quantity,
                unitPrice: new Prisma.Decimal(
                  item.unitPrice.toFixed(2),
                ),
              })),
            },

            payment: {
              create: {
                amount: total,
                status: "PENDING",
              },
            },
          },
          select: {
            id: true,
            status: true,
            total: true,
          },
        });

        const result = formatResult(order.id, order.total);

        await tx.idempotencyRecord.update({
          where: {
            scope_key: {
              scope,
              key: idempotencyKey,
            },
          },
          data: {
            response: {
              id: result.id,
              status: result.status,
              total: result.total,
            },
          },
        });

        return result;
      },
      {
        maxWait: 10_000,
        timeout: 15_000,
      },
    );
  } catch (error) {
    if (error instanceof OrderServiceError) {
      throw error;
    }

    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      // Another request may have reserved this key first.
      const existing = await prisma.idempotencyRecord.findUnique({
        where: {
          scope_key: {
            scope,
            key: idempotencyKey,
          },
        },
      });

      if (!existing) {
        throw new OrderServiceError(
          "Could not safely process this request. Please retry.",
          409,
        );
      }

      if (existing.requestHash !== requestHash) {
        throw new OrderServiceError(
          "Idempotency key was already used with a different request",
          409,
        );
      }

      if (!existing.response) {
        throw new OrderServiceError(
          "The original request is still being processed. Please retry.",
          409,
        );
      }

      return validateStoredResponse(existing.response);
    }

    throw error;
  }
}
