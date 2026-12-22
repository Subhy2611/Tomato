
import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import request from "supertest";

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";

import app from "../../src/app";
import { prisma } from "../../src/database/prisma";

const JWT_SECRET = process.env.JWT_SECRET;

if (!JWT_SECRET || JWT_SECRET.length < 32) {
  throw new Error("JWT_SECRET is missing or invalid");
}

describe("Order Status API Integration Tests", () => {
  let customerId: string;
  let restaurantOwnerId: string;
  let anotherRestaurantOwnerId: string;
  let adminId: string;
  let restaurantId: string;

  let customerToken: string;
  let restaurantToken: string;
  let anotherRestaurantToken: string;
  let adminToken: string;

  const idempotencyKey = () => `route-test-${randomUUID()}`;

  const createToken = (userId: string, role: string) =>
    jwt.sign(
      { sub: userId, role },
      JWT_SECRET!,
      { expiresIn: 3600 },
    );

  beforeEach(async () => {
    const customer = await prisma.user.create({
      data: {
        name: "Route Test Customer",
        email: `customer-${randomUUID()}@test.local`,
        passwordHash: "test-hash",
        role: "CUSTOMER",
      },
    });

    customerId = customer.id;

    const restaurantOwner = await prisma.user.create({
      data: {
        name: "Route Test Restaurant Owner",
        email: `restaurant-${randomUUID()}@test.local`,
        passwordHash: "test-hash",
        role: "RESTAURANT",
      },
    });

    restaurantOwnerId = restaurantOwner.id;

    const anotherOwner = await prisma.user.create({
      data: {
        name: "Another Restaurant Owner",
        email: `another-${randomUUID()}@test.local`,
        passwordHash: "test-hash",
        role: "RESTAURANT",
      },
    });

    anotherRestaurantOwnerId = anotherOwner.id;

    const admin = await prisma.user.create({
      data: {
        name: "Route Test Admin",
        email: `admin-${randomUUID()}@test.local`,
        passwordHash: "test-hash",
        role: "ADMIN",
      },
    });

    adminId = admin.id;

    const restaurant = await prisma.restaurant.create({
      data: {
        userId: restaurantOwnerId,
        name: "Route Test Restaurant",
        latitude: 23.6739,
        longitude: 86.9524,
        isActive: true,
      },
    });

    restaurantId = restaurant.id;

    customerToken = createToken(customerId, "CUSTOMER");
    restaurantToken = createToken(restaurantOwnerId, "RESTAURANT");
    anotherRestaurantToken = createToken(
      anotherRestaurantOwnerId,
      "RESTAURANT",
    );
    adminToken = createToken(adminId, "ADMIN");
  });

  afterEach(async () => {
    const orders = await prisma.order.findMany({
      where: { customerId },
      select: { id: true },
    });

    const orderIds = orders.map((order) => order.id);

    if (orderIds.length > 0) {
      await prisma.outboxEvent.deleteMany({
        where: { aggregateId: { in: orderIds } },
      });

      await prisma.dispatchOffer.deleteMany({
        where: { orderId: { in: orderIds } },
      });

      await prisma.deliveryAssignment.deleteMany({
        where: { orderId: { in: orderIds } },
      });

      await prisma.paymentEvent.deleteMany({
        where: {
          payment: {
            orderId: { in: orderIds },
          },
        },
      });

      await prisma.payment.deleteMany({
        where: { orderId: { in: orderIds } },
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
          in: [
            customerId,
            restaurantOwnerId,
            anotherRestaurantOwnerId,
            adminId,
          ],
        },
      },
    });
  });

  const createTestOrder = async () => {
    const response = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${customerToken}`)
      .set("Idempotency-Key", idempotencyKey())
      .send({
        restaurantId,
        deliveryLat: 23.6739,
        deliveryLng: 86.9524,
        items: [
          {
            name: "Test Burger",
            quantity: 2,
            unitPrice: 150,
          },
        ],
      });

    expect(response.status).toBe(201);

    return response.body.order.id as string;
  };

  it("rejects requests without authentication", async () => {
    const response = await request(app)
      .post(`/api/orders/${randomUUID()}/status`)
      .send({ status: "CANCELLED" });

    expect(response.status).toBe(401);
  });

  it("rejects customers from updating order status", async () => {
    const orderId = await createTestOrder();

    const response = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${customerToken}`)
      .send({ status: "CANCELLED" });

    expect(response.status).toBe(403);
  });

  it("rejects invalid request bodies", async () => {
    const orderId = await createTestOrder();

    const response = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${restaurantToken}`)
      .send({ status: "INVALID_STATUS" });

    expect(response.status).toBe(400);
  });

  it("rejects additional unexpected request fields", async () => {
    const orderId = await createTestOrder();

    const response = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${restaurantToken}`)
      .send({
        status: "CANCELLED",
        paymentStatus: "SUCCEEDED",
      });

    expect(response.status).toBe(400);
  });

  it("rejects malformed order IDs", async () => {
    const response = await request(app)
      .post("/api/orders/not-a-uuid/status")
      .set("Authorization", `Bearer ${restaurantToken}`)
      .send({ status: "CANCELLED" });

    expect(response.status).toBe(400);
  });

  it("returns 404 for unknown valid order IDs", async () => {
    const response = await request(app)
      .post(`/api/orders/${randomUUID()}/status`)
      .set("Authorization", `Bearer ${restaurantToken}`)
      .send({ status: "CANCELLED" });

    expect(response.status).toBe(404);
  });

  it("allows the owning restaurant to cancel its order", async () => {
    const orderId = await createTestOrder();

    const response = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${restaurantToken}`)
      .send({ status: "CANCELLED" });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      success: true,
      order: {
        id: orderId,
        status: "CANCELLED",
      },
    });
  });

  it("rejects a different restaurant owner", async () => {
    const orderId = await createTestOrder();

    const response = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${anotherRestaurantToken}`)
      .send({ status: "CANCELLED" });

    expect(response.status).toBe(403);
  });

  it("allows an admin to cancel an order", async () => {
    const orderId = await createTestOrder();

    const response = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "CANCELLED" });

    expect(response.status).toBe(200);
    expect(response.body.order.status).toBe("CANCELLED");
  });

  it("rejects acceptance when payment is pending", async () => {
    const orderId = await createTestOrder();

    const response = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${restaurantToken}`)
      .send({ status: "ACCEPTED" });

    expect(response.status).toBe(409);
  });

  it("allows acceptance after successful payment", async () => {
    const orderId = await createTestOrder();

    await prisma.payment.update({
      where: { orderId },
      data: { status: "SUCCEEDED" },
    });

    const response = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${restaurantToken}`)
      .send({ status: "ACCEPTED" });

    expect(response.status).toBe(200);
    expect(response.body.order.status).toBe("ACCEPTED");
  });
});
