
import { randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
} from "vitest";

import { prisma } from "../../src/database/prisma";
import {
  ensureRedisConnection,
  redis,
} from "../../src/config/redis";
import {
  enqueueDispatchJob,
  dispatchQueue,
} from "../../src/queues/dispatch.queue";
import {
  startDispatchWorker,
  closeDispatchWorker,
} from "../../src/workers/dispatch.worker";

const RIDER_GEO_KEY = "tomato:riders:geo";

const createdUserIds: string[] = [];
const createdRestaurantIds: string[] = [];
const createdRiderIds: string[] = [];
const createdOrderIds: string[] = [];
const dispatchJobIds: string[] = [];

const delay = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function createFixture(
  orderStatus: "READY" | "ACCEPTED",
  paymentStatus: "PENDING" | "SUCCEEDED",
) {
  const customer = await prisma.user.create({
    data: {
      name: "Dispatch Test Customer",
      email: `customer-${randomUUID()}@test.local`,
      passwordHash: "test-hash",
      role: "CUSTOMER",
    },
  });
  createdUserIds.push(customer.id);

  const restaurantOwner = await prisma.user.create({
    data: {
      name: "Dispatch Test Restaurant",
      email: `restaurant-${randomUUID()}@test.local`,
      passwordHash: "test-hash",
      role: "RESTAURANT",
    },
  });
  createdUserIds.push(restaurantOwner.id);

  const riderUser = await prisma.user.create({
    data: {
      name: "Dispatch Test Rider",
      email: `rider-${randomUUID()}@test.local`,
      passwordHash: "test-hash",
      role: "RIDER",
    },
  });
  createdUserIds.push(riderUser.id);

  const restaurant = await prisma.restaurant.create({
    data: {
      userId: restaurantOwner.id,
      name: "Dispatch Test Restaurant",
      latitude: 23.6739,
      longitude: 86.9524,
      isActive: true,
    },
  });
  createdRestaurantIds.push(restaurant.id);

  const rider = await prisma.rider.create({
    data: {
      userId: riderUser.id,
      isAvailable: true,
      capacity: 2,
      activeOrders: 0,
      lastSeenAt: new Date(),
    },
  });
  createdRiderIds.push(rider.id);

  const order = await prisma.order.create({
    data: {
      customerId: customer.id,
      restaurantId: restaurant.id,
      status: orderStatus,
      total: 300,
      deliveryLat: 23.6745,
      deliveryLng: 86.9530,
      payment: {
        create: {
          amount: 300,
          status: paymentStatus,
        },
      },
    },
  });
  createdOrderIds.push(order.id);

  return { order, rider };
}

async function createSecondRider() {
  const riderUser = await prisma.user.create({
    data: {
      name: "Dispatch Test Second Rider",
      email: `second-rider-${randomUUID()}@test.local`,
      passwordHash: "test-hash",
      role: "RIDER",
    },
  });
  createdUserIds.push(riderUser.id);

  const rider = await prisma.rider.create({
    data: {
      userId: riderUser.id,
      isAvailable: true,
      capacity: 2,
      activeOrders: 0,
      lastSeenAt: new Date(),
    },
  });
  createdRiderIds.push(rider.id);

  return rider;
}

async function waitForJobCompletion(jobId: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const job = await dispatchQueue.getJob(jobId);

    if (!job) {
      throw new Error(`Dispatch job ${jobId} disappeared`);
    }

    const state = await job.getState();

    if (state === "completed") {
      return;
    }

    if (state === "failed") {
      throw new Error(
        `Dispatch job failed: ${job.failedReason}`,
      );
    }

    await delay(50);
  }

  throw new Error(`Dispatch job ${jobId} did not complete`);
}

async function runDispatch(orderId: string) {
  const jobId = `m45-${randomUUID()}`;
  dispatchJobIds.push(jobId);

  await enqueueDispatchJob({
    outboxEventId: jobId,
    orderId,
  });

  await waitForJobCompletion(jobId);
}

async function expireOfferAndWait(
  offerId: string,
  orderId: string,
) {
  await prisma.dispatchOffer.update({
    where: { id: offerId },
    data: {
      expiresAt: new Date(Date.now() - 1000),
    },
  });

  const expiryJobId = `m46-expire-${randomUUID()}`;
  dispatchJobIds.push(expiryJobId);

  await dispatchQueue.add(
    "expire-offer",
    {
      offerId,
      orderId,
    },
    { jobId: expiryJobId },
  );

  await waitForJobCompletion(expiryJobId);
}

async function findRetryJob(
  orderId: string,
  retryAttempt: number,
) {
  const jobs = await dispatchQueue.getJobs(
    ["delayed", "waiting", "active", "completed", "failed"],
    0,
    -1,
  );

  return jobs.find((job) => {
    if (
      job.name !== "dispatch-order" ||
      job.data.orderId !== orderId
    ) {
      return false;
    }

    const attempt =
      "retryAttempt" in job.data
        ? job.data.retryAttempt ?? 0
        : 0;

    return attempt === retryAttempt;
  });
}

describe("Dispatch Worker — M4.5, M4.6, M4.11 and M4.12", () => {
  beforeAll(async () => {
    await ensureRedisConnection();
    startDispatchWorker();
  });

  afterEach(async () => {
    // Remove test-created dispatch and expiry jobs.
    for (const jobId of dispatchJobIds) {
      const job = await dispatchQueue.getJob(jobId);

      if (job) {
        await job.remove().catch(() => undefined);
      }
    }
    dispatchJobIds.length = 0;

    if (createdOrderIds.length > 0) {
      const offers = await prisma.dispatchOffer.findMany({
        where: { orderId: { in: createdOrderIds } },
        select: { id: true },
      });

      for (const offer of offers) {
        const expiryJob = await dispatchQueue.getJob(
          `offer-expiry-${offer.id}`,
        );

        if (expiryJob) {
          await expiryJob.remove().catch(() => undefined);
        }

        // Remove bounded redispatch retry jobs created after expiry.
        for (let attempt = 0; attempt < 5; attempt++) {
          const retryJob = await dispatchQueue.getJob(
            `dispatch-retry-offer-expired-${offer.id}-${attempt}`,
          );

          if (retryJob) {
            await retryJob.remove().catch(() => undefined);
          }
        }
      }

      // Remove retry jobs created by no-rider scenarios.
      const remainingJobs = await dispatchQueue.getJobs(
        ["delayed", "waiting", "active", "completed", "failed"],
        0,
        -1,
      );

      for (const job of remainingJobs) {
        if (createdOrderIds.includes(job.data.orderId)) {
          await job.remove().catch(() => undefined);
        }
      }

      await prisma.dispatchOffer.deleteMany({
        where: { orderId: { in: createdOrderIds } },
      });

      await prisma.payment.deleteMany({
        where: { orderId: { in: createdOrderIds } },
      });

      await prisma.order.deleteMany({
        where: { id: { in: createdOrderIds } },
      });
    }

    createdOrderIds.length = 0;

    if (createdRiderIds.length > 0) {
      await redis.zrem(
        RIDER_GEO_KEY,
        ...createdRiderIds,
      );

      await prisma.rider.deleteMany({
        where: { id: { in: createdRiderIds } },
      });
    }
    createdRiderIds.length = 0;

    if (createdRestaurantIds.length > 0) {
      await prisma.restaurant.deleteMany({
        where: { id: { in: createdRestaurantIds } },
      });
    }
    createdRestaurantIds.length = 0;

    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({
        where: { id: { in: createdUserIds } },
      });
    }
    createdUserIds.length = 0;
  });

  afterAll(async () => {
    await closeDispatchWorker();
    await dispatchQueue.close();
  });

  // M4.5 — READY and successful payment gate.

  it("creates an offer for a READY order with successful payment", async () => {
    const { order, rider } = await createFixture(
      "READY",
      "SUCCEEDED",
    );

    await redis.geoadd(
      RIDER_GEO_KEY,
      86.9524,
      23.6739,
      rider.id,
    );

    await runDispatch(order.id);

    const offers = await prisma.dispatchOffer.findMany({
      where: { orderId: order.id },
    });

    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({
      orderId: order.id,
      riderId: rider.id,
      status: "PENDING",
    });

    expect(offers[0].expiresAt.getTime()).toBeGreaterThan(
      Date.now() + 25_000,
    );

    expect(offers[0].expiresAt.getTime()).toBeLessThanOrEqual(
      Date.now() + 30_000,
    );

    // Verify BullMQ scheduled the offer expiry.
    const expiryJob = await dispatchQueue.getJob(
      `offer-expiry-${offers[0].id}`,
    );

    expect(expiryJob).toBeDefined();
    expect(await expiryJob!.getState()).toBe("delayed");

    const scheduledExpiryTime =
      expiryJob!.timestamp + expiryJob!.delay;

    expect(
      Math.abs(
        scheduledExpiryTime -
          offers[0].expiresAt.getTime(),
      ),
    ).toBeLessThan(1500);
  });

  it("does not dispatch a READY order with pending payment", async () => {
    const { order, rider } = await createFixture(
      "READY",
      "PENDING",
    );

    await redis.geoadd(
      RIDER_GEO_KEY,
      86.9524,
      23.6739,
      rider.id,
    );

    await runDispatch(order.id);

    const offers = await prisma.dispatchOffer.findMany({
      where: { orderId: order.id },
    });

    expect(offers).toHaveLength(0);
  });

  it("does not dispatch an order that is not READY", async () => {
    const { order, rider } = await createFixture(
      "ACCEPTED",
      "SUCCEEDED",
    );

    await redis.geoadd(
      RIDER_GEO_KEY,
      86.9524,
      23.6739,
      rider.id,
    );

    await runDispatch(order.id);

    const offers = await prisma.dispatchOffer.findMany({
      where: { orderId: order.id },
    });

    expect(offers).toHaveLength(0);
  });

  // M4.6 — Offer expiry and redispatch.

  it("expires a pending offer and initiates redispatch", async () => {
    const { order, rider } = await createFixture(
      "READY",
      "SUCCEEDED",
    );

    await redis.geoadd(
      RIDER_GEO_KEY,
      86.9524,
      23.6739,
      rider.id,
    );

    await runDispatch(order.id);

    const offer = await prisma.dispatchOffer.findFirst({
      where: { orderId: order.id },
    });

    expect(offer).toBeDefined();
    expect(offer!.status).toBe("PENDING");

    await expireOfferAndWait(offer!.id, order.id);

    const updatedOffer = await prisma.dispatchOffer.findUnique({
      where: { id: offer!.id },
    });

    expect(updatedOffer?.status).toBe("EXPIRED");

    // Verify redispatch was scheduled.
    const retryJobId =
      `dispatch-retry-offer-expired-${offer!.id}-0`;

    const retryJob = await dispatchQueue.getJob(retryJobId);

    expect(retryJob).toBeDefined();
    expect(retryJob!.name).toBe("dispatch-order");
    expect(retryJob!.data.orderId).toBe(order.id);
  });

  // M4.11 — Skip previously offered riders.

  it("skips an expired rider and offers the order to the next eligible rider", async () => {
    const { order, rider: firstRider } = await createFixture(
      "READY",
      "SUCCEEDED",
    );

    const secondRider = await createSecondRider();

    // First rider is closest to the restaurant.
    await redis.geoadd(
      RIDER_GEO_KEY,
      86.9524,
      23.6739,
      firstRider.id,
    );

    // Second rider is farther away but remains within dispatch radius.
    await redis.geoadd(
      RIDER_GEO_KEY,
      86.9550,
      23.6739,
      secondRider.id,
    );

    // Initial dispatch should select the nearest rider.
    await runDispatch(order.id);

    const firstOffer = await prisma.dispatchOffer.findFirst({
      where: { orderId: order.id },
    });

    expect(firstOffer).toBeDefined();
    expect(firstOffer!.riderId).toBe(firstRider.id);
    expect(firstOffer!.status).toBe("PENDING");

    // Expire the first offer and wait for the expiry worker.
    await expireOfferAndWait(firstOffer!.id, order.id);

    const expiredOffer = await prisma.dispatchOffer.findUnique({
      where: { id: firstOffer!.id },
    });

    expect(expiredOffer?.status).toBe("EXPIRED");

    // The expiry worker schedules this redispatch job.
    const retryJobId =
      `dispatch-retry-offer-expired-${firstOffer!.id}-0`;

    dispatchJobIds.push(retryJobId);

    await waitForJobCompletion(retryJobId);

    const offers = await prisma.dispatchOffer.findMany({
      where: { orderId: order.id },
    });

    expect(offers).toHaveLength(2);

    const firstRiderOffers = offers.filter(
      (offer) => offer.riderId === firstRider.id,
    );

    const secondRiderOffers = offers.filter(
      (offer) => offer.riderId === secondRider.id,
    );

    expect(firstRiderOffers).toHaveLength(1);
    expect(firstRiderOffers[0].status).toBe("EXPIRED");

    expect(secondRiderOffers).toHaveLength(1);
    expect(secondRiderOffers[0].status).toBe("PENDING");
  });

  // M4.12 — No eligible riders and bounded retries.

  it("handles no eligible riders and stops after five retries", async () => {
    const { order } = await createFixture(
      "READY",
      "SUCCEEDED",
    );

    // Rider is deliberately not registered in Redis GEO.
    await runDispatch(order.id);

    const offers = await prisma.dispatchOffer.findMany({
      where: { orderId: order.id },
    });

    expect(offers).toHaveLength(0);

    // Initial dispatch should schedule retry attempt 1.
    let retryJob = await findRetryJob(order.id, 1);

    expect(retryJob).toBeDefined();
    expect(await retryJob!.getState()).toBe("delayed");

    // Promote and execute each scheduled retry.
    for (let attempt = 1; attempt <= 5; attempt++) {
      expect(retryJob).toBeDefined();

      dispatchJobIds.push(retryJob!.id!);

      await retryJob!.promote();
      await waitForJobCompletion(retryJob!.id!);

      if (attempt < 5) {
        retryJob = await findRetryJob(
          order.id,
          attempt + 1,
        );

        expect(retryJob).toBeDefined();
        expect(await retryJob!.getState()).toBe("delayed");
      }
    }

    // No sixth retry should be scheduled.
    const sixthRetry = await findRetryJob(order.id, 6);

    expect(sixthRetry).toBeUndefined();

    const finalOffers = await prisma.dispatchOffer.findMany({
      where: { orderId: order.id },
    });

    expect(finalOffers).toHaveLength(0);
  }, 30_000);
});
