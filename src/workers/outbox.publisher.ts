
import {
  OutboxStatus,
  Prisma,
} from "@prisma/client";

import { prisma } from "../database/prisma";
import { enqueueDispatchJob } from "../queues/dispatch.queue";

const OUTBOX_BATCH_SIZE = 25;
const OUTBOX_LEASE_MS = 60_000;

interface ClaimedOutboxEvent {
  id: string;
  aggregateId: string;
  eventType: string;
  lockedAt: Date;
}

interface PublishOutboxResult {
  claimed: number;
  published: number;
  failed: number;
}

class UnsupportedOutboxEventError extends Error {
  constructor(eventType: string) {
    super(`Unsupported outbox event type: ${eventType}`);
    this.name = "UnsupportedOutboxEventError";
  }
}

/**
 * Atomically claims pending events and abandoned processing events.
 *
 * FOR UPDATE SKIP LOCKED allows multiple publisher instances
 * to claim separate batches without blocking each other.
 *
 * Events with missing or expired leases can be reclaimed.
 */
async function claimOutboxEvents(): Promise<ClaimedOutboxEvent[]> {
  const now = new Date();

  const leaseExpiredBefore = new Date(
    now.getTime() - OUTBOX_LEASE_MS,
  );

  return prisma.$transaction(
    async (tx) => {
      return tx.$queryRaw<ClaimedOutboxEvent[]>(
        Prisma.sql`
          WITH candidates AS (
            SELECT "id"
            FROM "OutboxEvent"
            WHERE
              (
                "status" = ${OutboxStatus.PENDING}::"OutboxStatus"
              )
              OR
              (
                "status" = ${OutboxStatus.PROCESSING}::"OutboxStatus"
                AND (
                  "lockedAt" IS NULL
                  OR "lockedAt" <= ${leaseExpiredBefore}
                )
              )
            ORDER BY "createdAt" ASC
            LIMIT ${OUTBOX_BATCH_SIZE}
            FOR UPDATE SKIP LOCKED
          )
          UPDATE "OutboxEvent" AS event
          SET
            "status" = ${OutboxStatus.PROCESSING}::"OutboxStatus",
            "lockedAt" = ${now},
            "attempts" = event."attempts" + 1
          FROM candidates
          WHERE event."id" = candidates."id"
          RETURNING
            event."id",
            event."aggregateId",
            event."eventType",
            event."lockedAt"
        `,
      );
    },
    {
      maxWait: 10_000,
      timeout: 15_000,
    },
  );
}

/**
 * Publishes one claimed event and marks it as PUBLISHED.
 *
 * The lockedAt condition prevents an expired publisher
 * from overwriting the result of a newer claim.
 */
async function publishClaimedEvent(
  event: ClaimedOutboxEvent,
): Promise<void> {
  if (event.eventType !== "ORDER_READY_FOR_DISPATCH") {
    throw new UnsupportedOutboxEventError(event.eventType);
  }

  await enqueueDispatchJob({
    outboxEventId: event.id,
    orderId: event.aggregateId,
  });

  const result = await prisma.outboxEvent.updateMany({
    where: {
      id: event.id,
      status: OutboxStatus.PROCESSING,
      lockedAt: event.lockedAt,
    },
    data: {
      status: OutboxStatus.PUBLISHED,
      publishedAt: new Date(),
      lockedAt: null,
    },
  });

  if (result.count !== 1) {
    throw new Error(
      `Outbox event ${event.id} was claimed by another publisher`,
    );
  }
}

/**
 * Releases a failed claim so a later publisher pass
 * can retry it. Never overwrites a newer claim.
 */
async function releaseFailedEvent(
  event: ClaimedOutboxEvent,
): Promise<void> {
  await prisma.outboxEvent.updateMany({
    where: {
      id: event.id,
      status: OutboxStatus.PROCESSING,
      lockedAt: event.lockedAt,
    },
    data: {
      status: OutboxStatus.PENDING,
      lockedAt: null,
    },
  });
}

/**
 * Permanently fails an event with an unsupported event type.
 */
async function markUnsupportedEventFailed(
  event: ClaimedOutboxEvent,
): Promise<void> {
  await prisma.outboxEvent.updateMany({
    where: {
      id: event.id,
      status: OutboxStatus.PROCESSING,
      lockedAt: event.lockedAt,
    },
    data: {
      status: OutboxStatus.FAILED,
      lockedAt: null,
    },
  });
}

/**
 * Executes one publisher pass.
 *
 * Safe to invoke from a scheduler or dedicated worker process.
 */
export async function publishPendingOutboxEvents(): Promise<PublishOutboxResult> {
  const events = await claimOutboxEvents();

  let published = 0;
  let failed = 0;

  for (const event of events) {
    try {
      await publishClaimedEvent(event);

      published += 1;
    } catch (error) {
      failed += 1;

      try {
        if (error instanceof UnsupportedOutboxEventError) {
          await markUnsupportedEventFailed(event);
        } else {
          await releaseFailedEvent(event);
        }
      } catch (handlingError) {
        console.error(
          JSON.stringify({
            level: "error",
            message: "Failed to update outbox event after publication error",
            outboxEventId: event.id,
            error:
              handlingError instanceof Error
                ? handlingError.message
                : String(handlingError),
          }),
        );
      }

      console.error(
        JSON.stringify({
          level: "error",
          message: "Outbox event publication failed",
          outboxEventId: event.id,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }),
      );
    }
  }

  return {
    claimed: events.length,
    published,
    failed,
  };
}
