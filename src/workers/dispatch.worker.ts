
import { Job, Worker } from "bullmq";

import { prisma } from "../database/prisma";
import { createBullMQRedisConnection } from "../config/redis";

import {
  findEligibleRidersForOrder,
} from "../modules/dispatch/dispatch.service";

import {
  DISPATCH_QUEUE_NAME,
  DispatchJobData,
  OfferExpiryJobData,
  enqueueDispatchRetry,
  scheduleOfferExpiry,
} from "../queues/dispatch.queue";

const OFFER_DURATION_MS = 30_000;
const MAX_NO_RIDER_RETRIES = 5;
const MAX_RETRY_DELAY_MS = 30_000;

interface PendingOffer {
  offerId: string;
  orderId: string;
  expiresAt: Date;
}

interface DispatchResult {
  offer: PendingOffer | null;
}

function isDispatchJob(
  data: DispatchJobData | OfferExpiryJobData,
): data is DispatchJobData {
  return "outboxEventId" in data;
}

function getRetryDelay(retryAttempt: number): number {
  return Math.min(
    1000 * 2 ** Math.max(0, retryAttempt - 1),
    MAX_RETRY_DELAY_MS,
  );
}

/**
 * Creates an offer for the nearest eligible rider.
 *
 * The order row lock serializes dispatch attempts for the
 * same order. Offers do not reserve rider capacity:
 * acceptance must revalidate capacity atomically.
 */
async function dispatchOrder(
  job: Job<DispatchJobData | OfferExpiryJobData>,
  data: DispatchJobData,
): Promise<void> {
  // Ignore stale or ineligible dispatch jobs.
  const initialOrder = await prisma.order.findUnique({
    where: { id: data.orderId },
    select: {
      status: true,
      payment: {
        select: { status: true },
      },
      restaurant: {
        select: { isActive: true },
      },
      assignment: {
        select: { id: true },
      },
    },
  });

  if (
    !initialOrder ||
    initialOrder.status !== "READY" ||
    initialOrder.payment?.status !== "SUCCEEDED" ||
    !initialOrder.restaurant.isActive ||
    initialOrder.assignment
  ) {
    return;
  }

  // Never offer the same order to a rider twice.
  const previousOffers = await prisma.dispatchOffer.findMany({
    where: { orderId: data.orderId },
    select: { riderId: true },
  });

  const excludedRiderIds = previousOffers.map(
    (offer) => offer.riderId,
  );

  const candidates = await findEligibleRidersForOrder(
    data.orderId,
    excludedRiderIds,
  );

  const result = await prisma.$transaction(
    async (tx): Promise<DispatchResult> => {
      // Serialize dispatch attempts for this order.
      const lockedOrders = await tx.$queryRaw<
        Array<{ id: string }>
      >`
        SELECT id
        FROM "Order"
        WHERE id = ${data.orderId}::uuid
        FOR UPDATE
      `;

      if (lockedOrders.length === 0) {
        return { offer: null };
      }

      // Recheck all dispatch prerequisites under the lock.
      const order = await tx.order.findUnique({
        where: { id: data.orderId },
        select: {
          id: true,
          status: true,
          payment: {
            select: { status: true },
          },
          restaurant: {
            select: { isActive: true },
          },
          assignment: {
            select: { id: true },
          },
        },
      });

      if (
        !order ||
        order.status !== "READY" ||
        order.payment?.status !== "SUCCEEDED" ||
        !order.restaurant.isActive ||
        order.assignment
      ) {
        return { offer: null };
      }

      const now = new Date();

      // Expire overdue offers before looking for a new rider.
      await tx.dispatchOffer.updateMany({
        where: {
          orderId: data.orderId,
          status: "PENDING",
          expiresAt: { lte: now },
        },
        data: { status: "EXPIRED" },
      });

      // An unexpired offer already exists.
      const pendingOffer = await tx.dispatchOffer.findFirst({
        where: {
          orderId: data.orderId,
          status: "PENDING",
        },
        select: {
          id: true,
          orderId: true,
          expiresAt: true,
        },
      });

      if (pendingOffer) {
        return {
          offer: {
            offerId: pendingOffer.id,
            orderId: pendingOffer.orderId,
            expiresAt: pendingOffer.expiresAt,
          },
        };
      }

      // Re-read offer history while holding the order lock.
      const offerHistory = await tx.dispatchOffer.findMany({
        where: { orderId: data.orderId },
        select: { riderId: true },
      });

      const alreadyOffered = new Set(
        offerHistory.map((offer) => offer.riderId),
      );

      for (const candidate of candidates) {
        if (alreadyOffered.has(candidate.riderId)) {
          continue;
        }

        // Revalidate authoritative rider state.
        const rider = await tx.rider.findUnique({
          where: { id: candidate.riderId },
          select: {
            id: true,
            isAvailable: true,
            capacity: true,
            activeOrders: true,
            lastSeenAt: true,
          },
        });

        const freshnessCutoff = new Date(
          now.getTime() - 60_000,
        );

        if (
          !rider ||
          !rider.isAvailable ||
          rider.activeOrders >= rider.capacity ||
          !rider.lastSeenAt ||
          rider.lastSeenAt < freshnessCutoff ||
          rider.lastSeenAt > now
        ) {
          continue;
        }

        const createdOffer = await tx.dispatchOffer.create({
          data: {
            orderId: data.orderId,
            riderId: rider.id,
            status: "PENDING",
            expiresAt: new Date(
              now.getTime() + OFFER_DURATION_MS,
            ),
          },
          select: {
            id: true,
            orderId: true,
            expiresAt: true,
          },
        });

        return {
          offer: {
            offerId: createdOffer.id,
            orderId: createdOffer.orderId,
            expiresAt: createdOffer.expiresAt,
          },
        };
      }

      return { offer: null };
    },
    {
      maxWait: 10_000,
      timeout: 20_000,
    },
  );

  if (!result.offer) {
    const retryAttempt = data.retryAttempt ?? 0;

    if (retryAttempt < MAX_NO_RIDER_RETRIES) {
      const nextAttempt = retryAttempt + 1;

      await enqueueDispatchRetry(
        data.orderId,
        `${job.id ?? data.outboxEventId}-no-riders`,
        getRetryDelay(nextAttempt),
        nextAttempt,
      );
    }

    return;
  }

  // If scheduling fails, allow BullMQ to retry the dispatch job.
  // The existing pending offer will be recovered on retry.
  await scheduleOfferExpiry(
    {
      offerId: result.offer.offerId,
      orderId: result.offer.orderId,
    },
    result.offer.expiresAt.getTime() - Date.now(),
  );
}

/**
 * Expires an offer only after its deadline.
 * If the order remains READY and unassigned, dispatch continues.
 */
async function expireOffer(
  data: OfferExpiryJobData,
): Promise<void> {
  const shouldContinue = await prisma.$transaction(
    async (tx): Promise<boolean> => {
      const lockedOrders = await tx.$queryRaw<
        Array<{ id: string }>
      >`
        SELECT id
        FROM "Order"
        WHERE id = ${data.orderId}::uuid
        FOR UPDATE
      `;

      if (lockedOrders.length === 0) {
        return false;
      }

      // Capture time after acquiring the lock.
      const now = new Date();

      const offer = await tx.dispatchOffer.findUnique({
        where: { id: data.offerId },
        select: {
          id: true,
          orderId: true,
          status: true,
          expiresAt: true,
        },
      });

      // Validate the offer belongs to the supplied order.
      if (
        !offer ||
        offer.orderId !== data.orderId ||
        offer.expiresAt > now
      ) {
        return false;
      }

      if (offer.status === "PENDING") {
        await tx.dispatchOffer.updateMany({
          where: {
            id: offer.id,
            orderId: data.orderId,
            status: "PENDING",
            expiresAt: { lte: now },
          },
          data: { status: "EXPIRED" },
        });
      } else if (offer.status !== "EXPIRED") {
        return false;
      }

      // Do not continue if the order is no longer dispatchable.
      const order = await tx.order.findUnique({
        where: { id: data.orderId },
        select: {
          status: true,
          assignment: {
            select: { id: true },
          },
        },
      });

      return order?.status === "READY" && !order.assignment;
    },
    {
      maxWait: 10_000,
      timeout: 20_000,
    },
  );

  if (shouldContinue) {
    await enqueueDispatchRetry(
      data.orderId,
      `offer-expired-${data.offerId}`,
    );
  }
}

async function processDispatchJob(
  job: Job<DispatchJobData | OfferExpiryJobData>,
): Promise<void> {
  if (job.name === "dispatch-order") {
    if (!isDispatchJob(job.data)) {
      throw new Error("Invalid dispatch job payload");
    }

    await dispatchOrder(job, job.data);
    return;
  }

  if (job.name === "expire-offer") {
    if (isDispatchJob(job.data)) {
      throw new Error("Invalid offer expiry payload");
    }

    await expireOffer(job.data);
    return;
  }

  throw new Error(`Unsupported dispatch job: ${job.name}`);
}

// --------------------------------------------------
// WORKER LIFECYCLE
// --------------------------------------------------

let dispatchWorker: Worker<
  DispatchJobData | OfferExpiryJobData
> | null = null;

/**
 * Starts one dispatch worker instance.
 * Repeated calls return the existing worker.
 */
export function startDispatchWorker(): Worker<
  DispatchJobData | OfferExpiryJobData
> {
  if (dispatchWorker) {
    return dispatchWorker;
  }

  dispatchWorker = new Worker<
    DispatchJobData | OfferExpiryJobData
  >(
    DISPATCH_QUEUE_NAME,
    processDispatchJob,
    {
      connection: createBullMQRedisConnection(),
      concurrency: 10,
      skipVersionCheck: true,
    },
  );

  dispatchWorker.on("failed", (job, error) => {
    console.error("Dispatch job failed", {
      jobId: job?.id,
      jobName: job?.name,
      error: error.message,
    });
  });

  dispatchWorker.on("error", (error) => {
    console.error("Dispatch worker error", error);
  });

  return dispatchWorker;
}

/**
 * Gracefully closes the worker and releases its Redis connection.
 */
export async function closeDispatchWorker(): Promise<void> {
  if (!dispatchWorker) {
    return;
  }

  await dispatchWorker.close();
  dispatchWorker = null;
}
