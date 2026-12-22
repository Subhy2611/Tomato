
import { randomUUID } from "node:crypto";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";

import { prisma } from "../../src/database/prisma";
import {
  createOrder,
  OrderServiceError,
} from "../../src/modules/orders/order.service";
import type { CreateOrderInput } from "../../src/modules/orders/order.schemas";

describe("Order Service Integration Tests", () => {
  let customerId: string;
  let restaurantOwnerId: string;
  let restaurantId: string;

  const idempotencyKey = () => `test-${randomUUID()}`;

  const validInput: CreateOrderInput = {
    restaurantId: "",
    deliveryLat: 23.6739,
    deliveryLng: 86.9524,
    items: [
      {
        name: "Chicken Burger",
        quantity: 2,
        unitPrice: 150,
      },
      {
        name: "French Fries",
        quantity: 1,
        unitPrice: 80,
      },
    ],
  };

  beforeEach(async () => {
    const customer = await prisma.user.create({
      data: {
        name: "Test Customer",
        email: `customer-${randomUUID()}@test.local`,
        passwordHash: "test-hash",
        role: "CUSTOMER",
      },
    });

    customerId = customer.id;

    const restaurantOwner = await prisma.user.create({
      data: {
        name: "Test Restaurant Owner",
        email: `restaurant-${randomUUID()}@test.local`,
        passwordHash: "test-hash",
        role: "RESTAURANT",
      },
    });

    restaurantOwnerId = restaurantOwner.id;

    const restaurant = await prisma.restaurant.create({
      data: {
        userId: restaurantOwnerId,
        name: "Test Restaurant",
        latitude: 23.6739,
        longitude: 86.9524,
        isActive: true,
      },
    });

    restaurantId = restaurant.id;
  });

  afterEach(async () => {
    const orders = await prisma.order.findMany({
      where: { customerId },
      select: { id: true },
    });

    const orderIds = orders.map((order) => order.id);

    if (orderIds.length > 0) {
      await prisma.paymentEvent.deleteMany({
        where: {
          payment: {
            orderId: { in: orderIds },
          },
        },
      });

      await prisma.payment.deleteMany({
        where: {
          orderId: { in: orderIds },
        },
      });
    }

    await prisma.order.deleteMany({
      where: { customerId },
    });

    await prisma.idempotencyRecord.deleteMany({
      where: {
        scope: `create-order:${customerId}`,
      },
    });

    await prisma.restaurant.deleteMany({
      where: { id: restaurantId },
    });

    await prisma.user.deleteMany({
      where: {
        id: {
          in: [customerId, restaurantOwnerId],
        },
      },
    });
  });

  const getValidInput = (): CreateOrderInput => ({
    ...validInput,
    restaurantId,
  });

  it("creates an order with the correct total", async () => {
    const result = await createOrder(
      customerId,
      idempotencyKey(),
      getValidInput(),
    );

    expect(result).toMatchObject({
      status: "PLACED",
      total: "380.00",
    });

    const order = await prisma.order.findUnique({
      where: { id: result.id },
      include: {
        items: true,
        payment: true,
      },
    });

    expect(order).not.toBeNull();
    expect(order?.customerId).toBe(customerId);
    expect(order?.restaurantId).toBe(restaurantId);
    expect(order?.items).toHaveLength(2);
    expect(order?.payment?.status).toBe("PENDING");
    expect(order?.payment?.amount.toFixed(2)).toBe("380.00");
  });

  it("returns the original order for the same idempotency key and payload", async () => {
    const key = idempotencyKey();
    const input = getValidInput();

    const firstResult = await createOrder(
      customerId,
      key,
      input,
    );

    const secondResult = await createOrder(
      customerId,
      key,
      input,
    );

    expect(secondResult).toEqual(firstResult);

    const orderCount = await prisma.order.count({
      where: { customerId },
    });

    expect(orderCount).toBe(1);
  });

  it("rejects reuse of an idempotency key with a different payload", async () => {
    const key = idempotencyKey();
    const input = getValidInput();

    await createOrder(customerId, key, input);

    const changedInput: CreateOrderInput = {
      ...input,
      deliveryLat: 23.7,
    };

    await expect(
      createOrder(customerId, key, changedInput),
    ).rejects.toMatchObject({
      name: "OrderServiceError",
      statusCode: 409,
    });

    const orderCount = await prisma.order.count({
      where: { customerId },
    });

    expect(orderCount).toBe(1);
  });

  it("rejects orders from inactive restaurants without creating partial records", async () => {
    await prisma.restaurant.update({
      where: { id: restaurantId },
      data: { isActive: false },
    });

    const key = idempotencyKey();

    await expect(
      createOrder(customerId, key, getValidInput()),
    ).rejects.toMatchObject({
      name: "OrderServiceError",
      statusCode: 404,
    });

    const orderCount = await prisma.order.count({
      where: { customerId },
    });

    const idempotencyCount =
      await prisma.idempotencyRecord.count({
        where: {
          scope: `create-order:${customerId}`,
          key,
        },
      });

    expect(orderCount).toBe(0);
    expect(idempotencyCount).toBe(0);
  });

  it("creates only one order for concurrent requests using the same key", async () => {
    const key = idempotencyKey();
    const input = getValidInput();

    const [firstResult, secondResult] = await Promise.all([
      createOrder(customerId, key, input),
      createOrder(customerId, key, input),
    ]);

    expect(firstResult).toEqual(secondResult);

    const orderCount = await prisma.order.count({
      where: { customerId },
    });

    const idempotencyCount =
      await prisma.idempotencyRecord.count({
        where: {
          scope: `create-order:${customerId}`,
          key,
        },
      });

    expect(orderCount).toBe(1);
    expect(idempotencyCount).toBe(1);
  });
});
