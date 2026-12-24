
import { randomUUID } from "node:crypto";
import {
  createServer,
  get as httpGet,
  type IncomingMessage,
  type Server,
} from "node:http";
import type { AddressInfo } from "node:net";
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
import { publishTrackingEvent } from "../../src/modules/tracking/tracking.events";

const JWT_SECRET = process.env.JWT_SECRET;

if (!JWT_SECRET || JWT_SECRET.length < 32) {
  throw new Error("JWT_SECRET is missing or invalid");
}

describe("Order Tracking API Integration Tests", () => {
  let customerId: string;
  let anotherCustomerId: string;
  let restaurantOwnerId: string;
  let restaurantId: string;

  let customerToken: string;
  let restaurantToken: string;

  let server: Server | undefined;
  let activeResponse: IncomingMessage | undefined;
  let orderId: string;

  const createToken = (userId: string, role: string) =>
    jwt.sign(
      { sub: userId, role },
      JWT_SECRET!,
      { expiresIn: 3600 },
    );

  beforeEach(async () => {
    const customer = await prisma.user.create({
      data: {
        name: "Tracking Test Customer",
        email: `tracking-${randomUUID()}@test.local`,
        passwordHash: "test-hash",
        role: "CUSTOMER",
      },
    });

    customerId = customer.id;

    const anotherCustomer = await prisma.user.create({
      data: {
        name: "Another Tracking Customer",
        email: `another-tracking-${randomUUID()}@test.local`,
        passwordHash: "test-hash",
        role: "CUSTOMER",
      },
    });

    anotherCustomerId = anotherCustomer.id;

    const restaurantOwner = await prisma.user.create({
      data: {
        name: "Tracking Test Restaurant Owner",
        email: `tracking-restaurant-${randomUUID()}@test.local`,
        passwordHash: "test-hash",
        role: "RESTAURANT",
      },
    });

    restaurantOwnerId = restaurantOwner.id;

    const restaurant = await prisma.restaurant.create({
      data: {
        userId: restaurantOwnerId,
        name: "Tracking Test Restaurant",
        latitude: 23.6739,
        longitude: 86.9524,
        isActive: true,
      },
    });

    restaurantId = restaurant.id;

    customerToken = createToken(customerId, "CUSTOMER");
    restaurantToken = createToken(restaurantOwnerId, "RESTAURANT");

    const response = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${customerToken}`)
      .set("Idempotency-Key", `tracking-${randomUUID()}`)
      .send({
        restaurantId,
        deliveryLat: 23.6739,
        deliveryLng: 86.9524,
        items: [
          {
            name: "Tracking Test Burger",
            quantity: 1,
            unitPrice: 150,
          },
        ],
      });

    expect(response.status).toBe(201);
    orderId = response.body.order.id;
  });

  afterEach(async () => {
    activeResponse?.destroy();
    activeResponse = undefined;

    if (server) {
      await new Promise<void>((resolve) => {
        server!.close(() => resolve());
        server!.closeAllConnections();
      });

      server = undefined;
    }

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
      where: { scope: `create-order:${customerId}` },
    });

    await prisma.restaurant.deleteMany({
      where: { id: restaurantId },
    });

    await prisma.user.deleteMany({
      where: {
        id: {
          in: [
            customerId,
            anotherCustomerId,
            restaurantOwnerId,
          ],
        },
      },
    });
  });

  const startSseServer = async () => {
    server = createServer(app);

    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(0, "127.0.0.1", resolve);
    });

    const address = server.address() as AddressInfo;

    return `http://127.0.0.1:${address.port}`;
  };

  const connectToTracking = async (
    baseUrl: string,
  ): Promise<IncomingMessage> => {
    return new Promise((resolve, reject) => {
      const req = httpGet(
        `${baseUrl}/api/orders/${orderId}/track`,
        {
          headers: {
            Authorization: `Bearer ${customerToken}`,
          },
        },
        resolve,
      );

      req.on("error", reject);
    });
  };

  const waitForSseEvent = (
    response: IncomingMessage,
    expectedEvent: string,
  ): Promise<string> => {
    return new Promise((resolve, reject) => {
      let buffer = "";

      const cleanup = () => {
        clearTimeout(timeout);
        response.off("data", onData);
        response.off("error", onError);
        response.off("end", onEnd);
        response.off("close", onClose);
      };

      const timeout = setTimeout(() => {
        cleanup();
        reject(
          new Error(
            `Timed out waiting for SSE event: ${expectedEvent}`,
          ),
        );
      }, 5000);

      const onData = (chunk: Buffer | string) => {
        buffer += chunk.toString();

        const frames = buffer.split("\n\n");
        buffer = frames.pop() ?? "";

        for (const frame of frames) {
          const eventMatch = frame.match(/^event:\s*(.+)$/m);
          const dataMatch = frame.match(/^data:\s*(.+)$/m);

          if (
            eventMatch?.[1] === expectedEvent &&
            dataMatch?.[1]
          ) {
            cleanup();
            resolve(dataMatch[1]);
            return;
          }
        }
      };

      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };

      const onEnd = () => {
        cleanup();
        reject(
          new Error("SSE connection ended unexpectedly"),
        );
      };

      const onClose = () => {
        cleanup();
        reject(
          new Error("SSE connection closed unexpectedly"),
        );
      };

      response.on("data", onData);
      response.once("error", onError);
      response.once("end", onEnd);
      response.once("close", onClose);
    });
  };

  it("rejects requests without authentication", async () => {
    const response = await request(app)
      .get(`/api/orders/${orderId}/track`);

    expect(response.status).toBe(401);
  });

  it("rejects non-customer roles", async () => {
    const response = await request(app)
      .get(`/api/orders/${orderId}/track`)
      .set("Authorization", `Bearer ${restaurantToken}`);

    expect(response.status).toBe(403);
  });

  it("rejects malformed order IDs", async () => {
    const response = await request(app)
      .get("/api/orders/not-a-uuid/track")
      .set("Authorization", `Bearer ${customerToken}`);

    expect(response.status).toBe(400);
  });

  it("returns 404 for an unknown order", async () => {
    const response = await request(app)
      .get(`/api/orders/${randomUUID()}/track`)
      .set("Authorization", `Bearer ${customerToken}`);

    expect(response.status).toBe(404);
  });

  it("does not allow another customer to track the order", async () => {
    const anotherToken = createToken(
      anotherCustomerId,
      "CUSTOMER",
    );

    const response = await request(app)
      .get(`/api/orders/${orderId}/track`)
      .set("Authorization", `Bearer ${anotherToken}`);

    expect(response.status).toBe(404);
  });

  it("opens an SSE connection and sends the initial snapshot", async () => {
    const baseUrl = await startSseServer();
    const response = await connectToTracking(baseUrl);

    activeResponse = response;

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain(
      "text/event-stream",
    );

    const snapshot = JSON.parse(
      await waitForSseEvent(response, "SNAPSHOT"),
    );

    expect(snapshot).toMatchObject({
      orderId,
      orderStatus: "PLACED",
      rider: null,
    });
  });

  it("delivers a published tracking event to the connected customer", async () => {
    const baseUrl = await startSseServer();
    const response = await connectToTracking(baseUrl);

    activeResponse = response;

    expect(response.statusCode).toBe(200);

    await waitForSseEvent(response, "SNAPSHOT");

    await publishTrackingEvent(
      orderId,
      "LOCATION_UPDATED",
      {
        riderId: randomUUID(),
        latitude: 18.5204,
        longitude: 73.8567,
      },
    );

    const event = JSON.parse(
      await waitForSseEvent(response, "LOCATION_UPDATED"),
    );

    expect(event).toMatchObject({
      orderId,
      type: "LOCATION_UPDATED",
      data: {
        latitude: 18.5204,
        longitude: 73.8567,
      },
    });
  });
});
