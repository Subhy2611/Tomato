
import { createHash } from "node:crypto";

import {
  Prisma,
  OrderStatus,
  PaymentStatus,
  UserRole,
} from "@prisma/client";

import { prisma } from "../../database/prisma";
import { publishTrackingEvent } from "../tracking/tracking.events";

import type { CreateOrderInput } from "./order.schemas";
import type { UpdateOrderStatusInput } from "./order-status.schemas";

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

export interface UpdateOrderStatusResult {
  id: string;
  status: OrderStatus;
}

// --------------------------------------------------
// ORDER CREATION
// --------------------------------------------------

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

// --------------------------------------------------
// ORDER STATE MACHINE
// --------------------------------------------------

const allowedTransitions: Record<OrderStatus, OrderStatus[]> = {
  PLACED: [
    OrderStatus.ACCEPTED,
    OrderStatus.CANCELLED,
  ],
  ACCEPTED: [
    OrderStatus.READY,
    OrderStatus.CANCELLED,
  ],
  READY: [
    OrderStatus.PICKED_UP,
  ],
  PICKED_UP: [
    OrderStatus.DELIVERED,
  ],
  DELIVERED: [],
  CANCELLED: [],
};

const MAX_TRANSACTION_RETRIES = 3;

const TRANSACTION_MAX_WAIT_MS = 10_000;
const TRANSACTION_TIMEOUT_MS = 20_000;

export async function updateOrderStatus(
  orderId: string,
  userId: string,
  role: UserRole,
  input: UpdateOrderStatusInput,
): Promise<UpdateOrderStatusResult> {
  const nextStatus = input.status as OrderStatus;

  for (
    let attempt = 1;
    attempt <= MAX_TRANSACTION_RETRIES;
    attempt++
  ) {
    try {
      const result = await prisma.$transaction(
        async (tx) => {
          // Lock the order first to serialize concurrent status updates.
          const orders = await tx.$queryRaw<
            Array<{
              id: string;
              status: OrderStatus;
              paymentStatus: PaymentStatus | null;
              restaurantUserId: string;
            }>
          >`
            SELECT
              o.id,
              o.status,
              p.status AS "paymentStatus",
              r."userId" AS "restaurantUserId"
            FROM "Order" o
            INNER JOIN "Restaurant" r
              ON r.id = o."restaurantId"
            LEFT JOIN "Payment" p
              ON p."orderId" = o.id
            WHERE o.id = ${orderId}::uuid
            FOR UPDATE OF o
          `;

          const order = orders[0];

          if (!order) {
            throw new OrderServiceError(
              "Order not found",
              404,
            );
          }

          // Preserve restaurant ownership and admin override.
          if (role === UserRole.RESTAURANT) {
            if (order.restaurantUserId !== userId) {
              throw new OrderServiceError(
                "You cannot update this order",
                403,
              );
            }
          } else if (
            role !== UserRole.ADMIN &&
            role !== UserRole.RIDER
          ) {
            throw new OrderServiceError(
              "You cannot update this order",
              403,
            );
          }

          // Riders can only perform pickup and delivery transitions.
          if (
            role === UserRole.RIDER &&
            nextStatus !== OrderStatus.PICKED_UP &&
            nextStatus !== OrderStatus.DELIVERED
          ) {
            throw new OrderServiceError(
              "Riders can only pick up or deliver assigned orders",
              403,
            );
          }

          if (
            !allowedTransitions[order.status].includes(nextStatus)
          ) {
            throw new OrderServiceError(
              `Invalid order transition: ${order.status} to ${nextStatus}`,
              409,
            );
          }

          // Payment must succeed before restaurant acceptance.
          if (
            nextStatus === OrderStatus.ACCEPTED &&
            order.paymentStatus !== PaymentStatus.SUCCEEDED
          ) {
            throw new OrderServiceError(
              "Order cannot be accepted before successful payment",
              409,
            );
          }

          // Never cancel an order with an active rider assignment.
          if (nextStatus === OrderStatus.CANCELLED) {
            const activeAssignment =
              await tx.deliveryAssignment.findFirst({
                where: {
                  orderId,
                  status: "ACTIVE",
                },
                select: {
                  id: true,
                },
              });

            if (activeAssignment) {
              throw new OrderServiceError(
                "Order cannot be cancelled while a rider is assigned",
                409,
              );
            }
          }

          // Pickup and delivery require an active assignment.
          if (
            nextStatus === OrderStatus.PICKED_UP ||
            nextStatus === OrderStatus.DELIVERED
          ) {
            const assignment =
              await tx.deliveryAssignment.findUnique({
                where: {
                  orderId,
                },
                select: {
                  id: true,
                  riderId: true,
                  status: true,
                },
              });

            if (!assignment || assignment.status !== "ACTIVE") {
              throw new OrderServiceError(
                "No active rider assignment exists for this order",
                409,
              );
            }

            // Lock rider after order, consistent with dispatch acceptance.
            const lockedRiders = await tx.$queryRaw<
              Array<{ id: string }>
            >`
              SELECT id
              FROM "Rider"
              WHERE id = ${assignment.riderId}::uuid
              FOR UPDATE
            `;

            if (lockedRiders.length === 0) {
              throw new OrderServiceError(
                "Assigned rider not found",
                409,
              );
            }

            // Verify that the authenticated rider owns this assignment.
            if (role === UserRole.RIDER) {
              const rider = await tx.rider.findFirst({
                where: {
                  id: assignment.riderId,
                  userId,
                },
                select: {
                  id: true,
                },
              });

              if (!rider) {
                throw new OrderServiceError(
                  "This order is not assigned to you",
                  403,
                );
              }
            }

            // Capacity is released only on delivery completion.
            if (nextStatus === OrderStatus.DELIVERED) {
              const completedAt = new Date();

              const completedAssignment =
                await tx.deliveryAssignment.updateMany({
                  where: {
                    id: assignment.id,
                    orderId,
                    riderId: assignment.riderId,
                    status: "ACTIVE",
                  },
                  data: {
                    status: "COMPLETED",
                    completedAt,
                  },
                });

              if (completedAssignment.count !== 1) {
                throw new OrderServiceError(
                  "Assignment is no longer active",
                  409,
                );
              }

              // Guard against negative capacity counters.
              const releasedCapacity = await tx.rider.updateMany({
                where: {
                  id: assignment.riderId,
                  activeOrders: {
                    gt: 0,
                  },
                },
                data: {
                  activeOrders: {
                    decrement: 1,
                  },
                },
              });

              if (releasedCapacity.count !== 1) {
                throw new OrderServiceError(
                  "Rider capacity could not be released safely",
                  409,
                );
              }
            }
          }

          await tx.order.update({
            where: {
              id: orderId,
            },
            data: {
              status: nextStatus,
            },
          });

          // Store dispatch intent in the same transaction.
          if (nextStatus === OrderStatus.READY) {
            await tx.outboxEvent.create({
              data: {
                eventType: "ORDER_READY_FOR_DISPATCH",
                aggregateId: orderId,
                payload: {
                  orderId,
                },
              },
            });
          }

          return {
            id: orderId,
            status: nextStatus,
          };
        },
        {
          maxWait: TRANSACTION_MAX_WAIT_MS,
          timeout: TRANSACTION_TIMEOUT_MS,
          isolationLevel:
            Prisma.TransactionIsolationLevel.Serializable,
        },
      );

      // Publish only after the transaction has committed.
      // A tracking outage must not change the committed API result.
      try {
        await publishTrackingEvent(
          result.id,
          "ORDER_STATUS_UPDATED",
          {
            status: result.status,
          },
        );
      } catch (publishError) {
        console.error(
          "Failed to publish order status tracking update:",
          publishError,
        );
      }

      return result;
    } catch (error) {
      // Prisma may expose PostgreSQL serialization failures in two forms:
      // P2034 directly, or P2010 wrapping PostgreSQL SQLSTATE 40001.
      const isSerializationConflict =
        error instanceof Prisma.PrismaClientKnownRequestError &&
        (
          error.code === "P2034" ||
          (
            error.code === "P2010" &&
            error.meta?.code === "40001"
          )
        );

      if (
        isSerializationConflict &&
        attempt < MAX_TRANSACTION_RETRIES
      ) {
        // Retry serialization conflicts with a bounded attempt count.
        continue;
      }

      if (isSerializationConflict) {
        throw new OrderServiceError(
          "Order update conflicted with another request. Please retry.",
          409,
        );
      }

      throw error;
    }
  }

  throw new OrderServiceError(
    "Could not update order status. Please retry.",
    409,
  );
}

// --------------------------------------------------
// GET ORDER
// --------------------------------------------------

export async function getOrderById(
  orderId: string,
  userId: string,
  role: UserRole,
) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      payment: {
        select: {
          status: true,
          amount: true,
        },
      },
      restaurant: {
        select: {
          id: true,
          name: true,
          userId: true,
        },
      },
      items: true,
      assignment: {
        include: {
          rider: {
            select: {
              id: true,
              userId: true,
              locations: {
                orderBy: { recordedAt: "desc" },
                take: 1,
                select: {
                  latitude: true,
                  longitude: true,
                  recordedAt: true,
                },
              },
            },
          },
        },
      },
    },
  });

  if (!order) {
    throw new OrderServiceError("Order not found", 404);
  }

  const authorized =
    role === UserRole.ADMIN ||
    (role === UserRole.CUSTOMER && order.customerId === userId) ||
    (role === UserRole.RESTAURANT && order.restaurant.userId === userId) ||
    (role === UserRole.RIDER &&
      order.assignment?.rider.userId === userId);

  if (!authorized) {
    throw new OrderServiceError("Order not found", 404);
  }

  return {
    id: order.id,
    status: order.status,
    total: order.total.toFixed(2),
    currency: order.currency,
    paymentStatus: order.payment?.status ?? null,
    restaurant: {
      id: order.restaurant.id,
      name: order.restaurant.name,
    },
    items: order.items,
    delivery: {
      latitude: order.deliveryLat,
      longitude: order.deliveryLng,
      riderLocation: order.assignment?.rider.locations[0] ?? null,
    },
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  };
}
