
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
  updateOrderStatus,
  OrderServiceError,
} from "../../src/modules/orders/order.service";

import type { CreateOrderInput } from "../../src/modules/orders/order.schemas";

describe("Order Service Integration Tests", () => {
  let customerId: string;
  let restaurantOwnerId: string;
  let adminId: string;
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

    const admin = await prisma.user.create({
      data: {
        name: "Test Admin",
        email: `admin-${randomUUID()}@test.local`,
        passwordHash: "test-hash",
        role: "ADMIN",
      },
    });

    adminId = admin.id;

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
      await prisma.outboxEvent.deleteMany({
        where: {
          aggregateId: {
            in: orderIds,
          },
        },
      });

      await prisma.dispatchOffer.deleteMany({
        where: {
          orderId: {
            in: orderIds,
          },
        },
      });

      await prisma.deliveryAssignment.deleteMany({
        where: {
          orderId: {
            in: orderIds,
          },
        },
      });

      await prisma.paymentEvent.deleteMany({
        where: {
          payment: {
            orderId: {
              in: orderIds,
            },
          },
        },
      });

      await prisma.payment.deleteMany({
        where: {
          orderId: {
            in: orderIds,
          },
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
          in: [customerId, restaurantOwnerId, adminId],
        },
      },
    });
  });

  const getValidInput = (): CreateOrderInput => ({
    ...validInput,
    restaurantId,
  });

  const createTestOrder = async () => {
    return createOrder(
      customerId,
      idempotencyKey(),
      getValidInput(),
    );
  };

  const markPaymentSuccessful = async (orderId: string) => {
    await prisma.payment.update({
      where: { orderId },
      data: { status: "SUCCEEDED" },
    });
  };

  // --------------------------------------------------
  // ORDER CREATION TESTS
  // --------------------------------------------------

  it("creates an order with the correct total", async () => {
    const result = await createTestOrder();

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

  // --------------------------------------------------
  // ORDER STATE MACHINE TESTS
  // --------------------------------------------------

  it("rejects acceptance when payment is pending", async () => {
    const order = await createTestOrder();

    await expect(
      updateOrderStatus(
        order.id,
        restaurantOwnerId,
        "RESTAURANT",
        { status: "ACCEPTED" },
      ),
    ).rejects.toMatchObject({
      name: "OrderServiceError",
      statusCode: 409,
    });

    const savedOrder = await prisma.order.findUnique({
      where: { id: order.id },
    });

    expect(savedOrder?.status).toBe("PLACED");
  });

  it("allows acceptance after successful payment", async () => {
    const order = await createTestOrder();

    await markPaymentSuccessful(order.id);

    const result = await updateOrderStatus(
      order.id,
      restaurantOwnerId,
      "RESTAURANT",
      { status: "ACCEPTED" },
    );

    expect(result.status).toBe("ACCEPTED");
  });

  it("rejects updates from a different restaurant user", async () => {
    const order = await createTestOrder();

    const anotherRestaurantOwner = await prisma.user.create({
      data: {
        name: "Another Restaurant Owner",
        email: `other-${randomUUID()}@test.local`,
        passwordHash: "test-hash",
        role: "RESTAURANT",
      },
    });

    try {
      await expect(
        updateOrderStatus(
          order.id,
          anotherRestaurantOwner.id,
          "RESTAURANT",
          { status: "CANCELLED" },
        ),
      ).rejects.toMatchObject({
        name: "OrderServiceError",
        statusCode: 403,
      });
    } finally {
      await prisma.user.delete({
        where: { id: anotherRestaurantOwner.id },
      });
    }
  });

  it("rejects a customer from updating restaurant order status", async () => {
    const order = await createTestOrder();

    await expect(
      updateOrderStatus(
        order.id,
        customerId,
        "CUSTOMER",
        { status: "CANCELLED" },
      ),
    ).rejects.toMatchObject({
      name: "OrderServiceError",
      statusCode: 403,
    });
  });

  it("allows admin to update an order", async () => {
    const order = await createTestOrder();

    const result = await updateOrderStatus(
      order.id,
      adminId,
      "ADMIN",
      { status: "CANCELLED" },
    );

    expect(result.status).toBe("CANCELLED");
  });

  it("rejects invalid forward transitions", async () => {
    const order = await createTestOrder();

    await expect(
      updateOrderStatus(
        order.id,
        restaurantOwnerId,
        "RESTAURANT",
        { status: "READY" },
      ),
    ).rejects.toMatchObject({
      name: "OrderServiceError",
      statusCode: 409,
    });
  });

  it("allows cancellation from PLACED", async () => {
    const order = await createTestOrder();

    const result = await updateOrderStatus(
      order.id,
      restaurantOwnerId,
      "RESTAURANT",
      { status: "CANCELLED" },
    );

    expect(result.status).toBe("CANCELLED");
  });

  it("allows cancellation from ACCEPTED when no rider is assigned", async () => {
    const order = await createTestOrder();

    await markPaymentSuccessful(order.id);

    await updateOrderStatus(
      order.id,
      restaurantOwnerId,
      "RESTAURANT",
      { status: "ACCEPTED" },
    );

    const result = await updateOrderStatus(
      order.id,
      restaurantOwnerId,
      "RESTAURANT",
      { status: "CANCELLED" },
    );

    expect(result.status).toBe("CANCELLED");
  });

  it("rejects cancellation when an active rider assignment exists", async () => {
    const order = await createTestOrder();

    const riderUser = await prisma.user.create({
      data: {
        name: "Test Rider",
        email: `rider-${randomUUID()}@test.local`,
        passwordHash: "test-hash",
        role: "RIDER",
      },
    });

    const rider = await prisma.rider.create({
      data: {
        userId: riderUser.id,
        capacity: 2,
        activeOrders: 1,
        isAvailable: true,
      },
    });

    try {
      await prisma.deliveryAssignment.create({
        data: {
          orderId: order.id,
          riderId: rider.id,
          status: "ACTIVE",
        },
      });

      await expect(
        updateOrderStatus(
          order.id,
          restaurantOwnerId,
          "RESTAURANT",
          { status: "CANCELLED" },
        ),
      ).rejects.toMatchObject({
        name: "OrderServiceError",
        statusCode: 409,
      });

      const savedOrder = await prisma.order.findUnique({
        where: { id: order.id },
      });

      expect(savedOrder?.status).toBe("PLACED");
    } finally {
      await prisma.deliveryAssignment.deleteMany({
        where: { orderId: order.id },
      });

      await prisma.rider.delete({
        where: { id: rider.id },
      });

      await prisma.user.delete({
        where: { id: riderUser.id },
      });
    }
  });

  // --------------------------------------------------
  // DELIVERY LIFECYCLE REGRESSION TEST
  // --------------------------------------------------

  it("releases rider capacity on delivery without changing availability preference", async () => {
    const order = await createTestOrder();

    await markPaymentSuccessful(order.id);

    await updateOrderStatus(
      order.id,
      restaurantOwnerId,
      "RESTAURANT",
      { status: "ACCEPTED" },
    );

    await updateOrderStatus(
      order.id,
      restaurantOwnerId,
      "RESTAURANT",
      { status: "READY" },
    );

    const riderUser = await prisma.user.create({
      data: {
        name: "Test Delivery Rider",
        email: `delivery-rider-${randomUUID()}@test.local`,
        passwordHash: "test-hash",
        role: "RIDER",
      },
    });

    const rider = await prisma.rider.create({
      data: {
        userId: riderUser.id,
        capacity: 2,
        activeOrders: 1,
        isAvailable: false,
      },
    });

    try {
      await prisma.deliveryAssignment.create({
        data: {
          orderId: order.id,
          riderId: rider.id,
          status: "ACTIVE",
        },
      });

      await updateOrderStatus(
        order.id,
        adminId,
        "ADMIN",
        { status: "PICKED_UP" },
      );

      const result = await updateOrderStatus(
        order.id,
        adminId,
        "ADMIN",
        { status: "DELIVERED" },
      );

      expect(result.status).toBe("DELIVERED");

      const updatedRider = await prisma.rider.findUnique({
        where: { id: rider.id },
      });

      const updatedAssignment =
        await prisma.deliveryAssignment.findUnique({
          where: { orderId: order.id },
        });

      expect(updatedRider?.activeOrders).toBe(0);

      // Delivery must not override the rider's offline preference.
      expect(updatedRider?.isAvailable).toBe(false);

      expect(updatedAssignment?.status).toBe("COMPLETED");
      expect(updatedAssignment?.completedAt).not.toBeNull();
    } finally {
      await prisma.deliveryAssignment.deleteMany({
        where: { orderId: order.id },
      });

      await prisma.rider.delete({
        where: { id: rider.id },
      });

      await prisma.user.delete({
        where: { id: riderUser.id },
      });
    }
  });

  // --------------------------------------------------
  // OUTBOX EVENT TESTS
  // --------------------------------------------------

  it("creates one outbox event when an order becomes READY", async () => {
    const order = await createTestOrder();

    await markPaymentSuccessful(order.id);

    await updateOrderStatus(
      order.id,
      restaurantOwnerId,
      "RESTAURANT",
      { status: "ACCEPTED" },
    );

    const result = await updateOrderStatus(
      order.id,
      restaurantOwnerId,
      "RESTAURANT",
      { status: "READY" },
    );

    expect(result.status).toBe("READY");

    const events = await prisma.outboxEvent.findMany({
      where: {
        aggregateId: order.id,
        eventType: "ORDER_READY_FOR_DISPATCH",
      },
    });

    expect(events).toHaveLength(1);
    expect(events[0].status).toBe("PENDING");
  });

  it("does not create duplicate outbox events for repeated READY requests", async () => {
    const order = await createTestOrder();

    await markPaymentSuccessful(order.id);

    await updateOrderStatus(
      order.id,
      restaurantOwnerId,
      "RESTAURANT",
      { status: "ACCEPTED" },
    );

    await updateOrderStatus(
      order.id,
      restaurantOwnerId,
      "RESTAURANT",
      { status: "READY" },
    );

    await expect(
      updateOrderStatus(
        order.id,
        restaurantOwnerId,
        "RESTAURANT",
        { status: "READY" },
      ),
    ).rejects.toMatchObject({
      name: "OrderServiceError",
      statusCode: 409,
    });

    const eventCount = await prisma.outboxEvent.count({
      where: {
        aggregateId: order.id,
        eventType: "ORDER_READY_FOR_DISPATCH",
      },
    });

    expect(eventCount).toBe(1);
  });

  it("allows only one concurrent transition from PLACED", async () => {
    const order = await createTestOrder();

    const results = await Promise.allSettled([
      updateOrderStatus(
        order.id,
        restaurantOwnerId,
        "RESTAURANT",
        { status: "CANCELLED" },
      ),
      updateOrderStatus(
        order.id,
        restaurantOwnerId,
        "RESTAURANT",
        { status: "CANCELLED" },
      ),
    ]);

    const successful = results.filter(
      (result) => result.status === "fulfilled",
    );

    const failed = results.filter(
      (result) => result.status === "rejected",
    );

    expect(successful).toHaveLength(1);
    expect(failed).toHaveLength(1);

    const savedOrder = await prisma.order.findUnique({
      where: { id: order.id },
    });

    expect(savedOrder?.status).toBe("CANCELLED");
  });
});
