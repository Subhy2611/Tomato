
import type { Request, Response } from "express";
import { z } from "zod";
import { UserRole } from "@prisma/client";

import {
  subscribeToOrderTracking,
  type TrackingEvent,
} from "./tracking.events";

import {
  getTrackingSnapshot,
  TrackingServiceError,
} from "./tracking.service";

const uuidSchema = z.string().uuid();

const activeTrackingResponses = new Set<Response>();

export function closeTrackingConnections(): void {
  for (const response of activeTrackingResponses) {
    response.end();
  }

  activeTrackingResponses.clear();
}

export async function trackOrderController(
  req: Request,
  res: Response,
) {
  const orderId = req.params.id;

  if (
    typeof orderId !== "string" ||
    !uuidSchema.safeParse(orderId).success
  ) {
    return res.status(400).json({
      success: false,
      message: "A valid order ID is required",
    });
  }

  if (!req.user) {
    return res.status(401).json({
      success: false,
      message: "Authentication required",
    });
  }

  if (req.user.role !== UserRole.CUSTOMER) {
    return res.status(403).json({
      success: false,
      message: "Only customers can access live order tracking",
    });
  }

  let unsubscribe: (() => Promise<void>) | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;

  let closed = false;
  let snapshotSent = false;

  const pendingEvents: TrackingEvent[] = [];

  const cleanup = () => {
    if (closed) {
      return;
    }

    closed = true;

    if (heartbeat) {
      clearInterval(heartbeat);
    }

    activeTrackingResponses.delete(res);

    if (unsubscribe) {
      void unsubscribe().catch((error) => {
        console.error("Tracking unsubscribe failed:", error);
      });
    }
  };

  // Register cleanup before any asynchronous work.
  res.on("close", cleanup);

  try {
    unsubscribe = await subscribeToOrderTracking(
      orderId,
      (event) => {
        if (closed) {
          return;
        }

        if (!snapshotSent) {
          pendingEvents.push(event);
          return;
        }

        if (!res.writableEnded && !res.destroyed) {
          res.write(
            `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
          );
        }
      },
    );

    // The client may have disconnected while subscribing.
    if (closed) {
      await unsubscribe();
      return;
    }

    const snapshot = await getTrackingSnapshot(
      orderId,
      req.user.id,
    );

    // The client may also disconnect during the database query.
    if (closed) {
      await unsubscribe();
      return;
    }

    res.status(200);
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");

    res.flushHeaders();

    activeTrackingResponses.add(res);

    res.write(
      `event: SNAPSHOT\ndata: ${JSON.stringify(snapshot)}\n\n`,
    );

    snapshotSent = true;

    for (const event of pendingEvents) {
      if (closed || res.writableEnded || res.destroyed) {
        break;
      }

      res.write(
        `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      );
    }

    pendingEvents.length = 0;

    if (closed) {
      return;
    }

    heartbeat = setInterval(() => {
      if (!closed && !res.writableEnded && !res.destroyed) {
        res.write(": keep-alive\n\n");
      }
    }, 25_000);
  } catch (error) {
    if (unsubscribe) {
      await unsubscribe().catch((unsubscribeError) => {
        console.error(
          "Tracking unsubscribe failed:",
          unsubscribeError,
        );
      });

      unsubscribe = undefined;
    }

    if (closed || res.destroyed) {
      return;
    }

    if (res.headersSent) {
      return res.end();
    }

    if (error instanceof TrackingServiceError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }

    console.error("Order tracking error:", error);

    return res.status(503).json({
      success: false,
      message: "Live tracking is temporarily unavailable",
    });
  }
}
