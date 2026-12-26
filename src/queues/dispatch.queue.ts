
import { Queue } from "bullmq";
import { createBullMQRedisConnection } from "../config/redis";

export const DISPATCH_QUEUE_NAME = "tomato-order-dispatch";

export interface DispatchJobData {
  outboxEventId: string;
  orderId: string;
  retryAttempt?: number;
}

export interface OfferExpiryJobData {
  offerId: string;
  orderId: string;
}

export const dispatchQueue = new Queue<
  DispatchJobData | OfferExpiryJobData
>(DISPATCH_QUEUE_NAME, {
  connection: createBullMQRedisConnection(),
  skipVersionCheck: true,
  defaultJobOptions: {
    attempts: 5,
    backoff: {
      type: "exponential",
      delay: 1000,
    },
    removeOnComplete: { count: 1000 },
    removeOnFail: { count: 5000 },
  },
});

export async function enqueueDispatchJob(
  data: DispatchJobData,
): Promise<void> {
  await dispatchQueue.add("dispatch-order", data, {
    jobId: data.outboxEventId,
  });
}

export async function enqueueDispatchRetry(
  orderId: string,
  triggerId: string,
  delay = 0,
  retryAttempt = 0,
): Promise<void> {
  const jobId = `dispatch-retry-${triggerId}-${retryAttempt}`;

  await dispatchQueue.add(
    "dispatch-order",
    {
      outboxEventId: jobId,
      orderId,
      retryAttempt,
    },
    {
      jobId,
      delay: Math.max(0, delay),
    },
  );
}

export async function scheduleOfferExpiry(
  data: OfferExpiryJobData,
  delay: number,
): Promise<void> {
  await dispatchQueue.add("expire-offer", data, {
    jobId: `offer-expiry-${data.offerId}`,
    delay: Math.max(0, delay),
  });
}

export async function closeDispatchQueue(): Promise<void> {
  await dispatchQueue.close();
}
