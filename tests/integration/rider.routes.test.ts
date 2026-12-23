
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
import {
  redis,
  ensureRedisConnection,
} from "../../src/config/redis";

const JWT_SECRET = process.env.JWT_SECRET;

if (!JWT_SECRET || JWT_SECRET.length < 32) {
  throw new Error("JWT_SECRET is missing or invalid");
}

const RIDER_GEO_KEY = "tomato:riders:geo";
const RIDER_GEO_FRESHNESS_KEY = "tomato:riders:geo:freshness";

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

  const gpsPayload = (
    recordedAt = new Date().toISOString(),
  ) => ({
    latitude: 23.6739,
    longitude: 86.9524,
    recordedAt,
  });

  const updateLocation = (
    payload: ReturnType<typeof gpsPayload>,
    requestedRiderId = riderId,
    token = riderToken,
  ) =>
    request(app)
      .post(`/api/riders/${requestedRiderId}/location`)
      .set("Authorization", `Bearer ${token}`)
      .send(payload);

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
    // Remove only this test rider's Redis GEO entries.
    if (riderId) {
      await ensureRedisConnection();

      await redis.zrem(
        RIDER_GEO_KEY,
        riderId,
      );

      await redis.zrem(
        RIDER_GEO_FRESHNESS_KEY,
        riderId,
      );
    }

    if (riderUserId) {
      await prisma.rider.deleteMany({
        where: { userId: riderUserId },
      });
    }

    await prisma.user.deleteMany({
      where: {
        id: {
          in: [riderUserId, customerUserId].filter(Boolean),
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

  // M3.3 GPS integration tests

  it("accepts a valid GPS update and persists it in PostgreSQL and Redis", async () => {
    const recordedAt = new Date().toISOString();

    const response = await updateLocation(
      gpsPayload(recordedAt),
    );

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      success: true,
      rider: {
        riderId,
        latitude: 23.6739,
        longitude: 86.9524,
        duplicate: false,
      },
    });

    const savedLocation = await prisma.riderLocation.findFirst({
      where: { riderId },
      orderBy: { recordedAt: "desc" },
    });

    expect(savedLocation).not.toBeNull();
    expect(savedLocation?.latitude).toBe(23.6739);
    expect(savedLocation?.longitude).toBe(86.9524);

    const updatedRider = await prisma.rider.findUnique({
      where: { id: riderId },
    });

    expect(updatedRider?.lastSeenAt?.getTime()).toBe(
      new Date(recordedAt).getTime(),
    );

    await ensureRedisConnection();

    const redisPosition = await redis.geopos(
      RIDER_GEO_KEY,
      riderId,
    );

    expect(redisPosition[0]).not.toBeNull();
    expect(Number(redisPosition[0]![0])).toBeCloseTo(
      86.9524,
      4,
    );
    expect(Number(redisPosition[0]![1])).toBeCloseTo(
      23.6739,
      4,
    );

    const redisTimestamp = await redis.zscore(
      RIDER_GEO_FRESHNESS_KEY,
      riderId,
    );

    expect(Number(redisTimestamp)).toBe(
      new Date(recordedAt).getTime(),
    );
  });

  it("rejects latitude outside the valid range", async () => {
    const response = await updateLocation({
      ...gpsPayload(),
      latitude: 91,
    });

    expect(response.status).toBe(400);
  });

  it("rejects longitude outside the valid range", async () => {
    const response = await updateLocation({
      ...gpsPayload(),
      longitude: -181,
    });

    expect(response.status).toBe(400);
  });

  it("rejects non-numeric GPS coordinates", async () => {
    const response = await updateLocation({
      ...gpsPayload(),
      latitude: "invalid" as unknown as number,
    });

    expect(response.status).toBe(400);
  });

  it("rejects invalid GPS timestamps", async () => {
    const response = await updateLocation({
      ...gpsPayload(),
      recordedAt: "not-a-date",
    });

    expect(response.status).toBe(400);
  });

  it("rejects GPS timestamps too far in the future", async () => {
    const futureTimestamp = new Date(
      Date.now() + 60_000,
    ).toISOString();

    const response = await updateLocation(
      gpsPayload(futureTimestamp),
    );

    expect(response.status).toBe(400);
  });

  it("rejects stale GPS updates", async () => {
    const firstTimestamp = new Date(
      Date.now() - 5_000,
    ).toISOString();

    const staleTimestamp = new Date(
      Date.now() - 10_000,
    ).toISOString();

    const firstResponse = await updateLocation(
      gpsPayload(firstTimestamp),
    );

    expect(firstResponse.status).toBe(200);

    const staleResponse = await updateLocation(
      gpsPayload(staleTimestamp),
    );

    expect(staleResponse.status).toBe(409);
  });

  it("accepts an identical GPS retry without creating another location record", async () => {
    const recordedAt = new Date().toISOString();
    const payload = gpsPayload(recordedAt);

    const firstResponse = await updateLocation(payload);
    const retryResponse = await updateLocation(payload);

    expect(firstResponse.status).toBe(200);
    expect(retryResponse.status).toBe(200);
    expect(retryResponse.body.rider.duplicate).toBe(true);

    const locationCount = await prisma.riderLocation.count({
      where: { riderId },
    });

    expect(locationCount).toBe(1);
  });

  it("rejects conflicting coordinates for an existing timestamp", async () => {
    const recordedAt = new Date().toISOString();

    const firstResponse = await updateLocation(
      gpsPayload(recordedAt),
    );

    expect(firstResponse.status).toBe(200);

    const conflictingResponse = await updateLocation({
      latitude: 22.5726,
      longitude: 88.3639,
      recordedAt,
    });

    expect(conflictingResponse.status).toBe(409);

    const locationCount = await prisma.riderLocation.count({
      where: { riderId },
    });

    expect(locationCount).toBe(1);
  });

  it("rejects GPS updates for another rider's ID", async () => {
    const response = await updateLocation(
      gpsPayload(),
      randomUUID(),
    );

    expect(response.status).toBe(404);
  });

  it("rejects customer attempts to submit rider GPS updates", async () => {
    const response = await updateLocation(
      gpsPayload(),
      riderId,
      customerToken,
    );

    expect(response.status).toBe(403);
  });
});
