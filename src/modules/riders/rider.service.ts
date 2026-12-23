
import { prisma } from "../../database/prisma";
import {
  redis,
  ensureRedisConnection,
} from "../../config/redis";

import type {
  UpdateAvailabilityInput,
  UpdateRiderLocationInput,
} from "./rider.schemas";

const RIDER_GEO_KEY = "tomato:riders:geo";
const RIDER_GEO_FRESHNESS_KEY = "tomato:riders:geo:freshness";

const MAX_FUTURE_TIMESTAMP_MS = 30_000;
const RIDER_OFFLINE_THRESHOLD_MS = 60_000;

/**
 * Atomically updates Redis GEO only when the incoming
 * timestamp is not older than the indexed timestamp.
 *
 * Equal timestamps are allowed for safe retries.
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
    throw new RiderServiceError(
      "Rider profile not found",
      404,
    );
  }

  return rider;
}

export async function updateRiderAvailability(
  userId: string,
  input: UpdateAvailabilityInput,
) {
  const rider = await prisma.rider.findUnique({
    where: { userId },
    select: {
      id: true,
      isAvailable: true,
      capacity: true,
      activeOrders: true,
    },
  });

  if (!rider) {
    throw new RiderServiceError(
      "Rider profile not found",
      404,
    );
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

  return prisma.rider.update({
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
}

/**
 * Accepts a rider GPS update.
 *
 * PostgreSQL is the authoritative location store.
 * Redis GEO is synchronized after the database commits.
 */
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
    // Lock the rider row to serialize concurrent GPS updates.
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

        // Identical retry: allow Redis synchronization to be repaired.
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

  // Synchronize Redis only after PostgreSQL has committed.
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
    console.error("Rider GEO synchronization failed:", error);

    throw new RiderServiceError(
      "GPS update was saved, but location synchronization is temporarily unavailable. Retry the same update.",
      503,
    );
  }

  return {
    riderId: result.riderId,
    latitude: result.latitude,
    longitude: result.longitude,
    recordedAt: result.recordedAt,
    online: Date.now() - result.recordedAt.getTime() <=
      RIDER_OFFLINE_THRESHOLD_MS,
    duplicate: result.duplicate,
  };
}
