
import { createHmac, randomUUID } from "node:crypto";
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

const PAYMENT_WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET;

if (!PAYMENT_WEBHOOK_SECRET || PAYMENT_WEBHOOK_SECRET.length < 16) {
  throw new Error("PAYMENT_WEBHOOK_SECRET is missing or invalid");
}

describe("Payment Webhook API Integration Tests", () => {
  let customerId: string;
  let restaurantOwnerId: string;
  let restaurantId: string;

  const createTestOrder = async () => {
    const order = await prisma.order.create({
      data: {
        customerId,
        restaurantId,
        status: "PLACED",
        total: 300,
        currency: "INR",
        deliveryLat: 23.6739,
        deliveryLng: 86.9524,
        items: {
          create: [
            {
              name: "Test Burger",
              quantity: 2,
              unitPrice: 150,
            },
          ],
        },
        payment: {
          create: {
            amount: 300,
            status: "PENDING",
          },
        },
      },
    });

    return order.id;
  };

  const createWebhookBody = (
    orderId: string,
    eventId = `event-${randomUUID()}`,
    amount = 300,
  ) =>
    JSON.stringify({
      id: eventId,
      type: "payment.succeeded",
      data: {
        order_id: orderId,
        amount,
      },
    });

  const createSignature = (
    rawBody: string,
    timestamp = Math.floor(Date.now() / 1000),
  ) => {
    const signature = createHmac(
      "sha256",
      PAYMENT_WEBHOOK_SECRET!,
    )
      .update(`${timestamp}.`)
      .update(rawBody)
      .digest("hex");

    return `t=${timestamp},v1=${signature}`;
  };

  const sendWebhook = (
    rawBody: string,
    timestamp = Math.floor(Date.now() / 1000),
  ) =>
    request(app)
      .post("/api/payments/webhook/")
      .set("Content-Type", "application/json")
      .set("X-Signature", createSignature(rawBody, timestamp))
      .send(rawBody);

  beforeEach(async () => {
    const customer = await prisma.user.create({
      data: {
        name: "Payment Test Customer",
        email: `customer-${randomUUID()}@test.local`,
        passwordHash: "test-hash",
        role: "CUSTOMER",
      },
    });

    customerId = customer.id;

    const restaurantOwner = await prisma.user.create({
      data: {
        name: "Payment Test Restaurant Owner",
        email: `restaurant-${randomUUID()}@test.local`,
        passwordHash: "test-hash",
        role: "RESTAURANT",
      },
    });

    restaurantOwnerId = restaurantOwner.id;

    const restaurant = await prisma.restaurant.create({
      data: {
        userId: restaurantOwnerId,
        name: "Payment Test Restaurant",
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
          aggregateId: { in: orderIds },
        },
      });

      await prisma.dispatchOffer.deleteMany({
        where: {
          orderId: { in: orderIds },
        },
      });

      await prisma.deliveryAssignment.deleteMany({
        where: {
          orderId: { in: orderIds },
        },
      });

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

  // --------------------------------------------------
  // SIGNATURE VALIDATION TESTS
  // --------------------------------------------------

  it("rejects requests without a signature", async () => {
    const response = await request(app)
      .post("/api/payments/webhook/")
      .set("Content-Type", "application/json")
      .send("{}");

    expect(response.status).toBe(401);
  });

  it("rejects malformed signature headers", async () => {
    const response = await request(app)
      .post("/api/payments/webhook/")
      .set("Content-Type", "application/json")
      .set("X-Signature", "invalid-signature")
      .send("{}");

    expect(response.status).toBe(401);
  });

  it("rejects signatures with an incorrect HMAC", async () => {
    const rawBody = JSON.stringify({
      id: "invalid-signature-event",
      type: "payment.succeeded",
      data: {
        order_id: randomUUID(),
        amount: 300,
      },
    });

    const timestamp = Math.floor(Date.now() / 1000);

    const response = await request(app)
      .post("/api/payments/webhook/")
      .set("Content-Type", "application/json")
      .set(
        "X-Signature",
        `${timestamp},v1=${"a".repeat(64)}`,
      )
      .send(rawBody);

    expect(response.status).toBe(401);
  });

  it("rejects expired signatures", async () => {
    const rawBody = JSON.stringify({});
    const expiredTimestamp =
      Math.floor(Date.now() / 1000) - 301;

    const response = await sendWebhook(
      rawBody,
      expiredTimestamp,
    );

    expect(response.status).toBe(401);
  });

  it("rejects signatures from the future beyond the allowed window", async () => {
    const rawBody = JSON.stringify({});
    const futureTimestamp =
      Math.floor(Date.now() / 1000) + 301;

    const response = await sendWebhook(
      rawBody,
      futureTimestamp,
    );

    expect(response.status).toBe(401);
  });

  // --------------------------------------------------
  // REQUEST VALIDATION TESTS
  // --------------------------------------------------

  it("rejects malformed JSON with a valid signature", async () => {
    const response = await sendWebhook(
      '{"id":"broken-json"',
    );

    expect(response.status).toBe(400);
  });

  it("rejects invalid webhook payloads", async () => {
    const rawBody = JSON.stringify({
      id: "invalid-payload-event",
      type: "payment.failed",
      data: {
        order_id: randomUUID(),
        amount: 300,
      },
    });

    const response = await sendWebhook(rawBody);

    expect(response.status).toBe(400);
  });

  it("rejects payloads with additional unexpected fields", async () => {
    const rawBody = JSON.stringify({
      id: "extra-field-event",
      type: "payment.succeeded",
      data: {
        order_id: randomUUID(),
        amount: 300,
        extra: "not-allowed",
      },
    });

    const response = await sendWebhook(rawBody);

    expect(response.status).toBe(400);
  });

  // --------------------------------------------------
  // PAYMENT PROCESSING TESTS
  // --------------------------------------------------

  it("processes a valid payment webhook successfully", async () => {
    const orderId = await createTestOrder();
    const rawBody = createWebhookBody(orderId);

    const response = await sendWebhook(rawBody);

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);

    const payment = await prisma.payment.findUnique({
      where: { orderId },
    });

    const event = await prisma.paymentEvent.findFirst({
      where: {
        payment: { orderId },
      },
    });

    expect(payment?.status).toBe("SUCCEEDED");
    expect(event).not.toBeNull();
    expect(event?.eventType).toBe("payment.succeeded");
  });

  it("rejects a webhook for an unknown order", async () => {
    const rawBody = createWebhookBody(randomUUID());

    const response = await sendWebhook(rawBody);

    expect(response.status).toBe(404);
  });

  it("rejects a payment amount that does not match the order", async () => {
    const orderId = await createTestOrder();

    const rawBody = createWebhookBody(
      orderId,
      `wrong-amount-${randomUUID()}`,
      301,
    );

    const response = await sendWebhook(rawBody);

    expect(response.status).toBe(400);

    const payment = await prisma.payment.findUnique({
      where: { orderId },
    });

    const eventCount = await prisma.paymentEvent.count({
      where: {
        payment: { orderId },
      },
    });

    expect(payment?.status).toBe("PENDING");
    expect(eventCount).toBe(0);
  });

  it("returns a successful duplicate response for the same event", async () => {
    const orderId = await createTestOrder();

    const rawBody = createWebhookBody(
      orderId,
      `duplicate-${randomUUID()}`,
    );

    const firstResponse = await sendWebhook(rawBody);
    const secondResponse = await sendWebhook(rawBody);

    expect(firstResponse.status).toBe(200);
    expect(secondResponse.status).toBe(200);

    expect(firstResponse.body.payment.duplicate).toBe(false);
    expect(secondResponse.body.payment.duplicate).toBe(true);

    const eventCount = await prisma.paymentEvent.count({
      where: {
        payment: { orderId },
      },
    });

    expect(eventCount).toBe(1);
  });

  it("rejects reuse of an event ID with an altered payload", async () => {
    const orderId = await createTestOrder();
    const eventId = `altered-${randomUUID()}`;

    const originalBody = createWebhookBody(
      orderId,
      eventId,
      300,
    );

    const alteredBody = createWebhookBody(
      orderId,
      eventId,
      301,
    );

    const firstResponse = await sendWebhook(originalBody);
    const secondResponse = await sendWebhook(alteredBody);

    expect(firstResponse.status).toBe(200);
    expect(secondResponse.status).toBe(409);

    const eventCount = await prisma.paymentEvent.count({
      where: {
        payment: { orderId },
      },
    });

    expect(eventCount).toBe(1);
  });

  it("rejects a different event after the payment has already succeeded", async () => {
    const orderId = await createTestOrder();

    const firstResponse = await sendWebhook(
      createWebhookBody(
        orderId,
        `first-${randomUUID()}`,
      ),
    );

    const secondResponse = await sendWebhook(
      createWebhookBody(
        orderId,
        `different-${randomUUID()}`,
      ),
    );

    expect(firstResponse.status).toBe(200);
    expect(firstResponse.body.payment.duplicate).toBe(false);

    expect(secondResponse.status).toBe(409);

    const eventCount = await prisma.paymentEvent.count({
      where: {
        payment: { orderId },
      },
    });

    const payment = await prisma.payment.findUnique({
      where: { orderId },
    });

    expect(eventCount).toBe(1);
    expect(payment?.status).toBe("SUCCEEDED");
  });

  // --------------------------------------------------
  // CONCURRENCY TESTS
  // --------------------------------------------------

  it("processes concurrent duplicate webhook requests only once", async () => {
    const orderId = await createTestOrder();

    const rawBody = createWebhookBody(
      orderId,
      `concurrent-${randomUUID()}`,
    );

    const [firstResponse, secondResponse] =
      await Promise.all([
        sendWebhook(rawBody),
        sendWebhook(rawBody),
      ]);

    expect(firstResponse.status).toBe(200);
    expect(secondResponse.status).toBe(200);

    const eventCount = await prisma.paymentEvent.count({
      where: {
        payment: { orderId },
      },
    });

    const payment = await prisma.payment.findUnique({
      where: { orderId },
    });

    expect(eventCount).toBe(1);
    expect(payment?.status).toBe("SUCCEEDED");
  });
});
