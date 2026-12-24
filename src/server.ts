
import "dotenv/config";

import app from "./app";
import { prisma } from "./database/prisma";
import { redis } from "./config/redis";

import { closeDispatchQueue } from "./queues/dispatch.queue";
import { publishPendingOutboxEvents } from "./workers/outbox.publisher";

import {
  startDispatchWorker,
  closeDispatchWorker,
} from "./workers/dispatch.worker";

import { closeTrackingEvents } from "./modules/tracking/tracking.events";
import {
  closeTrackingConnections,
} from "./modules/tracking/tracking.controller";

const PORT = Number(process.env.PORT) || 3000;
const OUTBOX_POLL_INTERVAL_MS = 1_000;

let shuttingDown = false;
let outboxPublishInFlight: Promise<void> | null = null;

const server = app.listen(PORT, () => {
  console.log(`Tomato Live API running on port ${PORT}`);

  startDispatchWorker();

  void publishOutbox();
});

/**
 * Prevent overlapping outbox publishing passes.
 * Track the active pass so shutdown can wait for it.
 */
function publishOutbox(): Promise<void> {
  if (shuttingDown) {
    return Promise.resolve();
  }

  if (outboxPublishInFlight) {
    return outboxPublishInFlight;
  }

  outboxPublishInFlight = (async () => {
    try {
      const result = await publishPendingOutboxEvents();

      if (result.claimed > 0) {
        console.log(
          JSON.stringify({
            level: "info",
            message: "Outbox publishing pass completed",
            ...result,
          }),
        );
      }
    } catch (error) {
      console.error("Outbox publisher error:", error);
    } finally {
      outboxPublishInFlight = null;
    }
  })();

  return outboxPublishInFlight;
}

const outboxTimer = setInterval(() => {
  void publishOutbox();
}, OUTBOX_POLL_INTERVAL_MS);

/**
 * Gracefully shuts down all application resources.
 */
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) {
    return;
  }

  shuttingDown = true;

  console.log(
    `${signal} received. Shutting down Tomato Live...`,
  );

  clearInterval(outboxTimer);

  try {
    // Stop accepting new HTTP requests.
    const serverClosed = new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });

    // Release long-lived SSE connections so server.close() can finish.
    closeTrackingConnections();

    await serverClosed;

    // Wait for an already-running outbox publishing pass.
    if (outboxPublishInFlight) {
      await outboxPublishInFlight;
    }

    // Close the dedicated tracking subscriber before shared Redis.
    await closeTrackingEvents();

    // Stop dispatch processing before closing its queue.
    await closeDispatchWorker();
    await closeDispatchQueue();

    // Close the application's shared Redis connection.
    if (redis.status === "ready") {
      await redis.quit();
    } else {
      redis.disconnect();
    }

    await prisma.$disconnect();

    console.log("Tomato Live shut down cleanly.");

    process.exit(0);
  } catch (error) {
    console.error("Graceful shutdown failed:", error);

    process.exit(1);
  }
}

process.once("SIGINT", () => {
  void shutdown("SIGINT");
});

process.once("SIGTERM", () => {
  void shutdown("SIGTERM");
});

export default server;
