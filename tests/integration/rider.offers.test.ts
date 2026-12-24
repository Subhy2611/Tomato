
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

describe("Rider Offer Integration Tests", () => {
  let customerUserId: string;
  let restaurantUserId: string;
  let restaurantId: string;

  const userIds: string[] = [];
  const riderIds: string[] = [];
  const orderIds: string[] = [];

  const riderTokens = new Map<string, string>();

  const createToken = (userId: string, role: string) =>
    jwt.sign(
      { sub: userId, role },
      JWT_SECRET!,
      { expiresIn: 3600 },
    );

  async function createRider(options?: {
    capacity?: number;
    activeOrders?: number;
    isAvailable?: boolean;
  }) {
    const user = await prisma.user.create({
      data: {
        name: "Offer Test Rider",
        email: `offer-rider-${randomUUID()}@test.local`,
        passwordHash: "test-hash",
        role: "RIDER",
      },
    });

    userIds.push(user.id);

    const rider = await prisma.rider.create({
      data: {
        userId: user.id,
        capacity: options?.capacity ?? 2,
        activeOrders: options?.activeOrders ?? 0,
        isAvailable: options?.isAvailable ?? true,
        lastSeenAt: new Date(),
      },
    });

    riderIds.push(rider.id);
    riderTokens.set(rider.id, createToken(user.id, "RIDER"));

    return rider;
  }

  async function createOrder(options?: {
    status?: "READY" | "PLACED";
    paymentStatus?: "SUCCEEDED" | "PENDING" | "FAILED";
  }) {
    const order = await prisma.order.create({
      data: {
        customerId: customerUserId,
        restaurantId,
        status: options?.status ?? "READY",
        total: 250,
        currency: "INR",
        deliveryLat: 23.6739,
        deliveryLng: 86.9524,
      },
    });

    orderIds.push(order.id);

    await prisma.payment.create({
      data: {
        orderId: order.id,
        amount: 250,
        status: options?.paymentStatus ?? "SUCCEEDED",
      },
    });

    return order;
  }

  async function createOffer(
    orderId: string,
    riderId: string,
    expiresAt = new Date(Date.now() + 30_000),
  ) {
    return prisma.dispatchOffer.create({
      data: {
        orderId,
        riderId,
        status: "PENDING",
        expiresAt,
      },
    });
  }

  // Attach authentication to each individual HTTP request.
  function riderRequest(riderId: string) {
    const token = riderTokens.get(riderId);

    if (!token) {
      throw new Error(`Missing token for rider ${riderId}`);
    }

    return {
      get: (path: string) =>
        request(app)
          .get(path)
          .set("Authorization", `Bearer ${token}`),

      post: (path: string) =>
        request(app)
          .post(path)
          .set("Authorization", `Bearer ${token}`),
    };
  }

  async function acceptOffer(riderId: string, offerId: string) {
    return riderRequest(riderId)
      .post(`/api/riders/${riderId}/offers/${offerId}/accept`)
      .send({});
  }

  async function rejectOffer(riderId: string, offerId: string) {
    return riderRequest(riderId)
      .post(`/api/riders/${riderId}/offers/${offerId}/reject`)
      .send({});
  }

  beforeEach(async () => {
    const customer = await prisma.user.create({
      data: {
        name: "Offer Test Customer",
        email: `offer-customer-${randomUUID()}@test.local`,
        passwordHash: "test-hash",
        role: "CUSTOMER",
      },
    });

    customerUserId = customer.id;
    userIds.push(customer.id);

    const restaurantUser = await prisma.user.create({
      data: {
        name: "Offer Test Restaurant",
        email: `offer-restaurant-${randomUUID()}@test.local`,
        passwordHash: "test-hash",
        role: "RESTAURANT",
      },
    });

    restaurantUserId = restaurantUser.id;
    userIds.push(restaurantUser.id);

    const restaurant = await prisma.restaurant.create({
      data: {
        userId: restaurantUserId,
        name: "Offer Test Restaurant",
        latitude: 23.6739,
        longitude: 86.9524,
        isActive: true,
      },
    });

    restaurantId = restaurant.id;
  });

  afterEach(async () => {
    if (orderIds.length > 0) {
      await prisma.deliveryAssignment.deleteMany({
        where: { orderId: { in: orderIds } },
      });

      await prisma.dispatchOffer.deleteMany({
        where: { orderId: { in: orderIds } },
      });

      await prisma.payment.deleteMany({
        where: { orderId: { in: orderIds } },
      });

      await prisma.order.deleteMany({
        where: { id: { in: orderIds } },
      });
    }

    if (riderIds.length > 0) {
      await prisma.dispatchOffer.deleteMany({
        where: { riderId: { in: riderIds } },
      });

      await prisma.deliveryAssignment.deleteMany({
        where: { riderId: { in: riderIds } },
      });

      await prisma.riderLocation.deleteMany({
        where: { riderId: { in: riderIds } },
      });

      await prisma.rider.deleteMany({
        where: { id: { in: riderIds } },
      });
    }

    if (restaurantId) {
      await prisma.restaurant.deleteMany({
        where: { id: restaurantId },
      });
    }

    if (userIds.length > 0) {
      await prisma.user.deleteMany({
        where: { id: { in: userIds } },
      });
    }

    userIds.length = 0;
    riderIds.length = 0;
    orderIds.length = 0;
    riderTokens.clear();
  });

  it("lists pending, unexpired offers for the authenticated rider", async () => {
    const rider = await createRider();
    const order = await createOrder();

    await createOffer(order.id, rider.id);

    const response = await riderRequest(rider.id)
      .get(`/api/riders/${rider.id}/offers`);

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.offers).toHaveLength(1);
    expect(response.body.offers[0]).toMatchObject({
      order_id: order.id,
    });
  });

  it("does not return expired offers", async () => {
    const rider = await createRider();
    const order = await createOrder();

    const offer = await createOffer(
      order.id,
      rider.id,
      new Date(Date.now() - 1_000),
    );

    const response = await riderRequest(rider.id)
      .get(`/api/riders/${rider.id}/offers`);

    expect(response.status).toBe(200);
    expect(response.body.offers).toHaveLength(0);

    const updatedOffer = await prisma.dispatchOffer.findUnique({
      where: { id: offer.id },
    });

    expect(updatedOffer?.status).toBe("EXPIRED");
  });

  it("prevents a rider from listing another rider's offers", async () => {
    const rider1 = await createRider();
    const rider2 = await createRider();

    const response = await riderRequest(rider1.id)
      .get(`/api/riders/${rider2.id}/offers`);

    expect(response.status).toBe(404);
  });

  it("accepts a valid offer and creates exactly one assignment", async () => {
    const rider = await createRider();
    const order = await createOrder();
    const offer = await createOffer(order.id, rider.id);

    const response = await acceptOffer(rider.id, offer.id);

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);

    const assignment = await prisma.deliveryAssignment.findUnique({
      where: { orderId: order.id },
    });

    expect(assignment).not.toBeNull();
    expect(assignment?.riderId).toBe(rider.id);
    expect(assignment?.status).toBe("ACTIVE");

    const updatedRider = await prisma.rider.findUnique({
      where: { id: rider.id },
    });

    expect(updatedRider?.activeOrders).toBe(1);

    const updatedOffer = await prisma.dispatchOffer.findUnique({
      where: { id: offer.id },
    });

    expect(updatedOffer?.status).toBe("ACCEPTED");
  });

  it("rejects acceptance when payment has not succeeded", async () => {
    const rider = await createRider();
    const order = await createOrder({
      paymentStatus: "PENDING",
    });

    const offer = await createOffer(order.id, rider.id);

    const response = await acceptOffer(rider.id, offer.id);

    expect(response.status).toBe(409);

    const assignment = await prisma.deliveryAssignment.findUnique({
      where: { orderId: order.id },
    });

    expect(assignment).toBeNull();
  });

  it("rejects acceptance when the order is not READY", async () => {
    const rider = await createRider();
    const order = await createOrder({
      status: "PLACED",
    });

    const offer = await createOffer(order.id, rider.id);

    const response = await acceptOffer(rider.id, offer.id);

    expect(response.status).toBe(409);
  });

  it("rejects an offer belonging to another rider", async () => {
    const rider1 = await createRider();
    const rider2 = await createRider();

    const order = await createOrder();
    const offer = await createOffer(order.id, rider2.id);

    const response = await acceptOffer(rider1.id, offer.id);

    expect(response.status).toBe(404);
  });

  it("rejects an offer and marks it REJECTED", async () => {
    const rider = await createRider();
    const order = await createOrder();
    const offer = await createOffer(order.id, rider.id);

    const response = await rejectOffer(rider.id, offer.id);

    expect(response.status).toBe(200);
    expect(response.body.status).toBe("REJECTED");

    const updatedOffer = await prisma.dispatchOffer.findUnique({
      where: { id: offer.id },
    });

    expect(updatedOffer?.status).toBe("REJECTED");
  });

  it("does not assign an order twice when two riders accept concurrently", async () => {
    const rider1 = await createRider();
    const rider2 = await createRider();

    const order = await createOrder();

    const offer1 = await createOffer(order.id, rider1.id);
    const offer2 = await createOffer(order.id, rider2.id);

    const responses = await Promise.all([
      acceptOffer(rider1.id, offer1.id),
      acceptOffer(rider2.id, offer2.id),
    ]);

    const successfulResponses = responses.filter(
      (response) => response.status === 200,
    );

    expect(successfulResponses).toHaveLength(1);

    const assignments = await prisma.deliveryAssignment.findMany({
      where: { orderId: order.id },
    });

    expect(assignments).toHaveLength(1);

    const acceptedOffers = await prisma.dispatchOffer.count({
      where: {
        orderId: order.id,
        status: "ACCEPTED",
      },
    });

    expect(acceptedOffers).toBe(1);
  });

  it("does not exceed rider capacity when accepting different orders concurrently", async () => {
    const rider = await createRider({
      capacity: 2,
      activeOrders: 1,
      isAvailable: true,
    });

    const order1 = await createOrder();
    const order2 = await createOrder();

    const offer1 = await createOffer(order1.id, rider.id);
    const offer2 = await createOffer(order2.id, rider.id);

    const responses = await Promise.all([
      acceptOffer(rider.id, offer1.id),
      acceptOffer(rider.id, offer2.id),
    ]);

    const successfulResponses = responses.filter(
      (response) => response.status === 200,
    );

    expect(successfulResponses).toHaveLength(1);

    const updatedRider = await prisma.rider.findUnique({
      where: { id: rider.id },
    });

    expect(updatedRider?.activeOrders).toBe(2);
    expect(updatedRider?.activeOrders).toBeLessThanOrEqual(
      updatedRider!.capacity,
    );

    const assignments = await prisma.deliveryAssignment.count({
      where: {
        riderId: rider.id,
        status: "ACTIVE",
      },
    });

    expect(assignments).toBe(1);

    // Reaching capacity must not overwrite the rider's
    // availability preference.
    expect(updatedRider?.isAvailable).toBe(true);
  });
});
