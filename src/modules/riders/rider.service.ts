
import { prisma } from "../../database/prisma";
import {
  redis,
  ensureRedisConnection,
} from "../../config/redis";
import { enqueueDispatchRetry } from "../../queues/dispatch.queue";
import { publishTrackingEvent } from "../tracking/tracking.events";

import type {
  UpdateAvailabilityInput,
  UpdateRiderLocationInput,
} from "./rider.schemas";

const RIDER_GEO_KEY = "tomato:riders:geo";
const RIDER_GEO_FRESHNESS_KEY = "tomato:riders:geo:freshness";

const MAX_FUTURE_TIMESTAMP_MS = 30_000;
const RIDER_OFFLINE_THRESHOLD_MS = 60_000;

const TRANSACTION_MAX_WAIT_MS = 10_000;
const TRANSACTION_TIMEOUT_MS = 20_000;

/**
 * Atomically updates Redis GEO only when the incoming
 * timestamp is not older than the indexed timestamp.
 */
const SYNC_RIDER_GEO_SCRIPT = `
local geoKey = KEYS[1]
local freshnessKey = KEYS[2]

local longitude = tonumber(ARGV[1])
local latitude = tonumber(ARGV[2])
local riderId = ARGV[3]
local incomingTimestamp = tonumber(ARGV[4])

local currentTimestamp = redis.call(
  "ZSCORE",
  freshnessKey,
  riderId
)

if currentTimestamp and tonumber(currentTimestamp) > incomingTimestamp then
  return 0
end

redis.call(
  "GEOADD",
  geoKey,
  longitude,
  latitude,
  riderId
)

redis.call(
  "ZADD",
  freshnessKey,
  incomingTimestamp,
  riderId
)

return 1
`;

export class RiderServiceError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
  ) {
    super(message);
    this.name = "RiderServiceError";
  }
}

// --------------------------------------------------
// RIDER PROFILE
// --------------------------------------------------

export async function getRiderProfile(userId: string) {
  const rider = await prisma.rider.findUnique({
    where: { userId },
    select: {
      id: true,
      userId: true,
      isAvailable: true,
      capacity: true,
      activeOrders: true,
      lastSeenAt: true,
      createdAt: true,
      updatedAt: true,
    },
  });

  if (!rider) {
    throw new RiderServiceError("Rider profile not found", 404);
  }

  return rider;
}

// --------------------------------------------------
// RIDER AVAILABILITY
// --------------------------------------------------

export async function updateRiderAvailability(
  userId: string,
  input: UpdateAvailabilityInput,
) {
  return prisma.$transaction(
    async (tx) => {
      const lockedRiders = await tx.$queryRaw<
        Array<{ id: string }>
      >`
        SELECT id
        FROM "Rider"
        WHERE "userId" = ${userId}::uuid
        FOR UPDATE
      `;

      const lockedRider = lockedRiders[0];

      if (!lockedRider) {
        throw new RiderServiceError("Rider profile not found", 404);
      }

      const rider = await tx.rider.findUnique({
        where: { id: lockedRider.id },
        select: {
          id: true,
          isAvailable: true,
          capacity: true,
          activeOrders: true,
        },
      });

      if (!rider) {
        throw new RiderServiceError("Rider profile not found", 404);
      }

      if (
        input.isAvailable &&
        rider.activeOrders >= rider.capacity
      ) {
        throw new RiderServiceError(
          "Rider has reached maximum delivery capacity",
          409,
        );
      }

      return tx.rider.update({
        where: { id: rider.id },
        data: {
          isAvailable: input.isAvailable,
        },
        select: {
          id: true,
          isAvailable: true,
          capacity: true,
          activeOrders: true,
          lastSeenAt: true,
          updatedAt: true,
        },
      });
    },
    {
      maxWait: TRANSACTION_MAX_WAIT_MS,
      timeout: TRANSACTION_TIMEOUT_MS,
    },
  );
}

// --------------------------------------------------
// RIDER OFFERS
// --------------------------------------------------

export async function getRiderOffers(
  userId: string,
  requestedRiderId: string,
) {
  const rider = await prisma.rider.findFirst({
    where: {
      id: requestedRiderId,
      userId,
    },
    select: {
      id: true,
    },
  });

  if (!rider) {
    throw new RiderServiceError(
      "Rider profile not found or access denied",
      404,
    );
  }

  const now = new Date();

  await prisma.dispatchOffer.updateMany({
    where: {
      riderId: rider.id,
      status: "PENDING",
      expiresAt: { lte: now },
    },
    data: {
      status: "EXPIRED",
    },
  });

  const offers = await prisma.dispatchOffer.findMany({
    where: {
      riderId: rider.id,
      status: "PENDING",
      expiresAt: { gt: now },
    },
    orderBy: {
      createdAt: "desc",
    },
    select: {
      id: true,
      orderId: true,
      expiresAt: true,
      createdAt: true,
      order: {
        select: {
          id: true,
          status: true,
          total: true,
          createdAt: true,
        },
      },
    },
  });

  return offers.map((offer) => ({
    offer_id: offer.id,
    order_id: offer.orderId,
    expires_at: offer.expiresAt,
    created_at: offer.createdAt,
    order: offer.order,
  }));
}

// --------------------------------------------------
// ACCEPT OFFER
// --------------------------------------------------

export async function acceptRiderOffer(
  userId: string,
  requestedRiderId: string,
  offerId: string,
) {
  const result = await prisma.$transaction(
    async (tx) => {
      const initialOffer =
        await tx.dispatchOffer.findUnique({
          where: { id: offerId },
          select: {
            id: true,
            orderId: true,
            riderId: true,
          },
        });

      if (
        !initialOffer ||
        initialOffer.riderId !== requestedRiderId
      ) {
        return { outcome: "NOT_FOUND" as const };
      }

      const lockedOrders = await tx.$queryRaw<
        Array<{ id: string }>
      >`
        SELECT id
        FROM "Order"
        WHERE id = ${initialOffer.orderId}::uuid
        FOR UPDATE
      `;

      if (lockedOrders.length === 0) {
        return { outcome: "NOT_FOUND" as const };
      }

      const lockedRiders = await tx.$queryRaw<
        Array<{ id: string }>
      >`
        SELECT id
        FROM "Rider"
        WHERE id = ${requestedRiderId}::uuid
          AND "userId" = ${userId}::uuid
        FOR UPDATE
      `;

      if (lockedRiders.length === 0) {
        return { outcome: "NOT_FOUND" as const };
      }

      const rider = await tx.rider.findUnique({
        where: { id: requestedRiderId },
        select: {
          id: true,
          isAvailable: true,
          capacity: true,
          activeOrders: true,
          lastSeenAt: true,
        },
      });

      if (!rider) {
        return { outcome: "NOT_FOUND" as const };
      }

      const offer = await tx.dispatchOffer.findUnique({
        where: { id: offerId },
        select: {
          id: true,
          orderId: true,
          riderId: true,
          status: true,
          expiresAt: true,
        },
      });

      if (
        !offer ||
        offer.riderId !== rider.id ||
        offer.orderId !== initialOffer.orderId
      ) {
        return { outcome: "NOT_FOUND" as const };
      }

      if (offer.status !== "PENDING") {
        return { outcome: "NOT_PENDING" as const };
      }

      const now = new Date();
      const freshnessCutoff = new Date(
        now.getTime() - RIDER_OFFLINE_THRESHOLD_MS,
      );

      if (offer.expiresAt <= now) {
        await tx.dispatchOffer.update({
          where: { id: offer.id },
          data: { status: "EXPIRED" },
        });

        return {
          outcome: "EXPIRED" as const,
          orderId: offer.orderId,
          offerId: offer.id,
        };
      }

      const order = await tx.order.findUnique({
        where: { id: offer.orderId },
        select: {
          id: true,
          status: true,
          payment: {
            select: {
              status: true,
            },
          },
          assignment: {
            select: {
              id: true,
            },
          },
        },
      });

      if (!order || order.status !== "READY") {
        return { outcome: "ORDER_NOT_READY" as const };
      }

      if (order.payment?.status !== "SUCCEEDED") {
        return {
          outcome: "PAYMENT_NOT_SUCCESSFUL" as const,
        };
      }

      if (order.assignment) {
        return { outcome: "ALREADY_ASSIGNED" as const };
      }

      if (
        !rider.isAvailable ||
        rider.activeOrders >= rider.capacity
      ) {
        return { outcome: "CAPACITY_REACHED" as const };
      }

      if (
        !rider.lastSeenAt ||
        rider.lastSeenAt < freshnessCutoff ||
        rider.lastSeenAt > now
      ) {
        return { outcome: "RIDER_OFFLINE" as const };
      }

      // Capacity is enforced independently of the rider's
      // availability preference. Do not automatically change
      // isAvailable when the rider reaches maximum capacity.
      const capacityUpdate = await tx.rider.updateMany({
        where: {
          id: rider.id,
          isAvailable: true,
          activeOrders: {
            lt: rider.capacity,
          },
          lastSeenAt: {
            gte: freshnessCutoff,
            lte: now,
          },
        },
        data: {
          activeOrders: {
            increment: 1,
          },
        },
      });

      if (capacityUpdate.count !== 1) {
        return { outcome: "CAPACITY_REACHED" as const };
      }

      const assignment =
        await tx.deliveryAssignment.create({
          data: {
            orderId: order.id,
            riderId: rider.id,
            status: "ACTIVE",
          },
          select: {
            id: true,
            orderId: true,
            riderId: true,
            status: true,
            assignedAt: true,
          },
        });

      await tx.dispatchOffer.update({
        where: { id: offer.id },
        data: { status: "ACCEPTED" },
      });

      await tx.dispatchOffer.updateMany({
        where: {
          orderId: order.id,
          status: "PENDING",
          id: { not: offer.id },
        },
        data: {
          status: "EXPIRED",
        },
      });

      return {
        outcome: "ACCEPTED" as const,
        assignment,
      };
    },
    {
      maxWait: TRANSACTION_MAX_WAIT_MS,
      timeout: TRANSACTION_TIMEOUT_MS,
    },
  );

  if (result.outcome === "ACCEPTED") {
    return result.assignment;
  }

  if (result.outcome === "EXPIRED") {
    await enqueueDispatchRetry(
      result.orderId,
      `expired-before-accept-${result.offerId}`,
    );
  }

  if (result.outcome === "NOT_FOUND") {
    throw new RiderServiceError(
      "Offer or rider not found",
      404,
    );
  }

  const messages: Record<string, string> = {
    NOT_PENDING: "This offer is no longer pending",
    EXPIRED: "This offer has expired",
    ORDER_NOT_READY: "Order is no longer ready for dispatch",
    PAYMENT_NOT_SUCCESSFUL: "Order payment is not successful",
    ALREADY_ASSIGNED: "Order has already been assigned",
    CAPACITY_REACHED: "Rider has reached maximum delivery capacity",
    RIDER_OFFLINE: "Rider is offline or location is stale",
  };

  throw new RiderServiceError(
    messages[result.outcome] ??
      "Offer could not be accepted",
    409,
  );
}

// --------------------------------------------------
// REJECT OFFER
// --------------------------------------------------

export async function rejectRiderOffer(
  userId: string,
  requestedRiderId: string,
  offerId: string,
) {
  const result = await prisma.$transaction(
    async (tx) => {
      const initialOffer =
        await tx.dispatchOffer.findUnique({
          where: { id: offerId },
          select: {
            id: true,
            orderId: true,
            riderId: true,
          },
        });

      if (
        !initialOffer ||
        initialOffer.riderId !== requestedRiderId
      ) {
        return { outcome: "NOT_FOUND" as const };
      }

      const lockedOrders = await tx.$queryRaw<
        Array<{ id: string }>
      >`
        SELECT id
        FROM "Order"
        WHERE id = ${initialOffer.orderId}::uuid
        FOR UPDATE
      `;

      if (lockedOrders.length === 0) {
        return { outcome: "NOT_FOUND" as const };
      }

      const lockedRiders = await tx.$queryRaw<
        Array<{ id: string }>
      >`
        SELECT id
        FROM "Rider"
        WHERE id = ${requestedRiderId}::uuid
          AND "userId" = ${userId}::uuid
        FOR UPDATE
      `;

      if (lockedRiders.length === 0) {
        return { outcome: "NOT_FOUND" as const };
      }

      const offer = await tx.dispatchOffer.findUnique({
        where: { id: offerId },
        select: {
          id: true,
          orderId: true,
          riderId: true,
          status: true,
          expiresAt: true,
        },
      });

      if (
        !offer ||
        offer.riderId !== requestedRiderId
      ) {
        return { outcome: "NOT_FOUND" as const };
      }

      if (offer.status !== "PENDING") {
        return { outcome: "NOT_PENDING" as const };
      }

      const expired = offer.expiresAt <= new Date();

      const updatedStatus = expired
        ? "EXPIRED" as const
        : "REJECTED" as const;

      await tx.dispatchOffer.update({
        where: { id: offer.id },
        data: {
          status: updatedStatus,
        },
      });

      const order = await tx.order.findUnique({
        where: { id: offer.orderId },
        select: {
          status: true,
          assignment: {
            select: { id: true },
          },
        },
      });

      return {
        outcome: "UPDATED" as const,
        orderId: offer.orderId,
        offerId: offer.id,
        status: updatedStatus,
        shouldRedispatch:
          order?.status === "READY" &&
          !order.assignment,
      };
    },
    {
      maxWait: TRANSACTION_MAX_WAIT_MS,
      timeout: TRANSACTION_TIMEOUT_MS,
    },
  );

  if (result.outcome === "NOT_FOUND") {
    throw new RiderServiceError(
      "Offer or rider not found",
      404,
    );
  }

  if (result.outcome === "NOT_PENDING") {
    throw new RiderServiceError(
      "This offer is no longer pending",
      409,
    );
  }

  if (result.shouldRedispatch) {
    await enqueueDispatchRetry(
      result.orderId,
      `offer-rejected-${result.offerId}`,
    );
  }

  return {
    offerId: result.offerId,
    status: result.status,
  };
}

// --------------------------------------------------
// RIDER GPS LOCATION
// --------------------------------------------------

export async function updateRiderLocation(
  userId: string,
  requestedRiderId: string,
  input: UpdateRiderLocationInput,
) {
  const recordedAt = new Date(input.recordedAt);
  const timestampMs = recordedAt.getTime();
  const now = Date.now();

  if (
    !Number.isFinite(timestampMs) ||
    timestampMs > now + MAX_FUTURE_TIMESTAMP_MS
  ) {
    throw new RiderServiceError(
      "GPS timestamp is invalid or too far in the future",
      400,
    );
  }

  const result = await prisma.$transaction(async (tx) => {
    const riders = await tx.$queryRaw<
      Array<{ id: string; lastSeenAt: Date | null }>
    >`
      SELECT id, "lastSeenAt"
      FROM "Rider"
      WHERE id = ${requestedRiderId}::uuid
        AND "userId" = ${userId}::uuid
      FOR UPDATE
    `;

    const rider = riders[0];

    if (!rider) {
      throw new RiderServiceError(
        "Rider profile not found or access denied",
        404,
      );
    }

    if (rider.lastSeenAt) {
      const lastTimestamp = rider.lastSeenAt.getTime();

      if (timestampMs < lastTimestamp) {
        throw new RiderServiceError(
          "Stale GPS update rejected",
          409,
        );
      }

      if (timestampMs === lastTimestamp) {
        const existingLocation =
          await tx.riderLocation.findFirst({
            where: {
              riderId: requestedRiderId,
              recordedAt: rider.lastSeenAt,
            },
          });

        if (
          !existingLocation ||
          existingLocation.latitude !== input.latitude ||
          existingLocation.longitude !== input.longitude
        ) {
          throw new RiderServiceError(
            "Conflicting GPS update for an existing timestamp",
            409,
          );
        }

        return {
          riderId: requestedRiderId,
          recordedAt: rider.lastSeenAt,
          latitude: existingLocation.latitude,
          longitude: existingLocation.longitude,
          duplicate: true,
        };
      }
    }

    const location = await tx.riderLocation.create({
      data: {
        riderId: requestedRiderId,
        latitude: input.latitude,
        longitude: input.longitude,
        recordedAt,
      },
    });

    await tx.rider.update({
      where: { id: requestedRiderId },
      data: {
        lastSeenAt: recordedAt,
      },
    });

    return {
      riderId: requestedRiderId,
      recordedAt: location.recordedAt,
      latitude: location.latitude,
      longitude: location.longitude,
      duplicate: false,
    };
  });

  // Synchronize the committed location with Redis GEO.
  try {
    await ensureRedisConnection();

    const syncResult = await redis.eval(
      SYNC_RIDER_GEO_SCRIPT,
      2,
      RIDER_GEO_KEY,
      RIDER_GEO_FRESHNESS_KEY,
      String(result.longitude),
      String(result.latitude),
      result.riderId,
      String(result.recordedAt.getTime()),
    );

    if (Number(syncResult) !== 1) {
      throw new Error(
        "Redis rejected a GPS update newer than its current index",
      );
    }
  } catch (error) {
    console.error(
      "Rider GEO synchronization failed:",
      error,
    );

    throw new RiderServiceError(
      "GPS update was saved, but location synchronization is temporarily unavailable. Retry the same update.",
      503,
    );
  }

  // A future-dated location must not be considered online.
  const locationAgeMs =
    Date.now() - result.recordedAt.getTime();

  const online =
    locationAgeMs >= 0 &&
    locationAgeMs <= RIDER_OFFLINE_THRESHOLD_MS;

  // Publish location updates to every order currently assigned
  // to this rider. Duplicate retries may re-publish an event
  // if an earlier Pub/Sub attempt failed.
  try {
    const activeAssignments =
      await prisma.deliveryAssignment.findMany({
        where: {
          riderId: result.riderId,
          status: "ACTIVE",
        },
        select: {
          orderId: true,
        },
      });

    await Promise.all(
      activeAssignments.map(({ orderId }) =>
        publishTrackingEvent(
          orderId,
          "LOCATION_UPDATED",
          {
            riderId: result.riderId,
            latitude: result.latitude,
            longitude: result.longitude,
            recordedAt: result.recordedAt.toISOString(),
            online,
            duplicate: result.duplicate,
          },
        ).catch((error) => {
          console.error(
            `Failed to publish tracking update for order ${orderId}:`,
            error,
          );
        }),
      ),
    );
  } catch (error) {
    // Tracking is best-effort: a Pub/Sub failure must not
    // turn an already committed GPS update into an API failure.
    console.error(
      "Failed to retrieve active assignments for tracking:",
      error,
    );
  }

  return {
    riderId: result.riderId,
    latitude: result.latitude,
    longitude: result.longitude,
    recordedAt: result.recordedAt,
    online,
    duplicate: result.duplicate,
  };
}
