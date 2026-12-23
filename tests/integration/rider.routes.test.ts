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

describe("Rider API Integration Tests", () => {
  let riderUserId: string;
  let customerUserId: string;
  let riderToken: string;
  let customerToken: string;
  let riderId: string;

  const createToken = (userId: string, role: string) =>
    jwt.sign(
      { sub: userId, role },
      JWT_SECRET!,
      { expiresIn: 3600 },
    );

  beforeEach(async () => {
    const riderUser = await prisma.user.create({
      data: {
        name: "Test Rider",
        email: `rider-${randomUUID()}@test.local`,
        passwordHash: "test-hash",
        role: "RIDER",
      },
    });

    riderUserId = riderUser.id;

    const customer = await prisma.user.create({
      data: {
        name: "Test Customer",
        email: `customer-${randomUUID()}@test.local`,
        passwordHash: "test-hash",
        role: "CUSTOMER",
      },
    });

    customerUserId = customer.id;

    const rider = await prisma.rider.create({
      data: {
        userId: riderUserId,
        isAvailable: false,
        capacity: 2,
        activeOrders: 0,
      },
    });

    riderId = rider.id;

    riderToken = createToken(riderUserId, "RIDER");
    customerToken = createToken(customerUserId, "CUSTOMER");
  });

  afterEach(async () => {
    await prisma.rider.deleteMany({
      where: { userId: riderUserId },
    });

    await prisma.user.deleteMany({
      where: {
        id: {
          in: [riderUserId, customerUserId],
        },
      },
    });
  });

  it("rejects unauthenticated requests", async () => {
    const response = await request(app)
      .get("/api/riders/me");

    expect(response.status).toBe(401);
  });

  it("rejects non-rider users", async () => {
    const response = await request(app)
      .get("/api/riders/me")
      .set("Authorization", `Bearer ${customerToken}`);

    expect(response.status).toBe(403);
  });

  it("retrieves the authenticated rider profile", async () => {
    const response = await request(app)
      .get("/api/riders/me")
      .set("Authorization", `Bearer ${riderToken}`);

    expect(response.status).toBe(200);

    expect(response.body).toMatchObject({
      success: true,
      rider: {
        id: riderId,
        userId: riderUserId,
        isAvailable: false,
        capacity: 2,
        activeOrders: 0,
      },
    });
  });

  it("returns 404 when a rider account has no profile", async () => {
    const user = await prisma.user.create({
      data: {
        name: "Unprovisioned Rider",
        email: `unprovisioned-${randomUUID()}@test.local`,
        passwordHash: "test-hash",
        role: "RIDER",
      },
    });

    try {
      const token = createToken(user.id, "RIDER");

      const response = await request(app)
        .get("/api/riders/me")
        .set("Authorization", `Bearer ${token}`);

      expect(response.status).toBe(404);
    } finally {
      await prisma.user.delete({
        where: { id: user.id },
      });
    }
  });

  it("allows a rider to become available", async () => {
    const response = await request(app)
      .patch("/api/riders/me/availability")
      .set("Authorization", `Bearer ${riderToken}`)
      .send({ isAvailable: true });

    expect(response.status).toBe(200);
    expect(response.body.rider.isAvailable).toBe(true);

    const updated = await prisma.rider.findUnique({
      where: { id: riderId },
    });

    expect(updated?.isAvailable).toBe(true);
  });

  it("allows a rider to become unavailable with active deliveries", async () => {
    await prisma.rider.update({
      where: { id: riderId },
      data: {
        isAvailable: true,
        activeOrders: 1,
      },
    });

    const response = await request(app)
      .patch("/api/riders/me/availability")
      .set("Authorization", `Bearer ${riderToken}`)
      .send({ isAvailable: false });

    expect(response.status).toBe(200);
    expect(response.body.rider.isAvailable).toBe(false);
    expect(response.body.rider.activeOrders).toBe(1);
  });

  it("rejects becoming available when at capacity", async () => {
    await prisma.rider.update({
      where: { id: riderId },
      data: {
        activeOrders: 2,
      },
    });

    const response = await request(app)
      .patch("/api/riders/me/availability")
      .set("Authorization", `Bearer ${riderToken}`)
      .send({ isAvailable: true });

    expect(response.status).toBe(409);
  });

  it("rejects invalid availability values", async () => {
    const response = await request(app)
      .patch("/api/riders/me/availability")
      .set("Authorization", `Bearer ${riderToken}`)
      .send({ isAvailable: "yes" });

    expect(response.status).toBe(400);
  });

  it("rejects additional fields such as capacity", async () => {
    const response = await request(app)
      .patch("/api/riders/me/availability")
      .set("Authorization", `Bearer ${riderToken}`)
      .send({
        isAvailable: true,
        capacity: 100,
        activeOrders: 0,
      });

    expect(response.status).toBe(400);
  });

  it("rejects customer attempts to update availability", async () => {
    const response = await request(app)
      .patch("/api/riders/me/availability")
      .set("Authorization", `Bearer ${customerToken}`)
      .send({ isAvailable: true });

    expect(response.status).toBe(403);
  });

  it("does not allow a rider to access another rider through an arbitrary ID", async () => {
    const response = await request(app)
      .get(`/api/riders/${randomUUID()}`)
      .set("Authorization", `Bearer ${riderToken}`);

    expect(response.status).toBe(404);
  });
});