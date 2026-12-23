
import { Queue } from "bullmq";
import { createBullMQRedisConnection } from "../config/redis";

export const DISPATCH_QUEUE_NAME = "tomato-order-dispatch";

export interface DispatchJobData {
  outboxEventId: string;
  orderId: string;
}

export const dispatchQueue = new Queue<DispatchJobData>(
  DISPATCH_QUEUE_NAME,
  {
    connection: createBullMQRedisConnection(),

    defaultJobOptions: {
      attempts: 5,

      backoff: {
        type: "exponential",
        delay: 1000,
      },

      removeOnComplete: {
        count: 1000,
      },

      removeOnFail: {
        count: 5000,
      },
    },
  },
);

/**
 * Publishes a dispatch job using the outbox event ID
 * as a stable BullMQ job ID.
 */
export async function enqueueDispatchJob(
  data: DispatchJobData,
): Promise<void> {
  await dispatchQueue.add(
    "dispatch-order",
    data,
    {
      jobId: data.outboxEventId,
    },
  );
}

/**
 * Gracefully closes the queue and its Redis connection.
 */
export async function closeDispatchQueue(): Promise<void> {
  await dispatchQueue.close();
}
