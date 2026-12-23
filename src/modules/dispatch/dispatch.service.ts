
import { prisma } from "../../database/prisma";
import {
  redis,
  ensureRedisConnection,
} from "../../config/redis";

const RIDER_GEO_KEY = "tomato:riders:geo";
const RIDER_OFFLINE_THRESHOLD_MS = 60_000;

const DEFAULT_DISPATCH_RADIUS_KM = 5;
const DEFAULT_MAX_CANDIDATES = 50;

export class DispatchServiceError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
  ) {
    super(message);
    this.name = "DispatchServiceError";
  }
}

export interface DispatchCandidate {
  riderId: string;
  distanceKm: number;
  capacity: number;
  activeOrders: number;
  availableSlots: number;
  lastSeenAt: Date;
}

interface GeoCandidate {
  riderId: string;
  distanceKm: number;
}

interface RiderCapacityRecord {
  id: string;
  capacity: number;
  activeOrders: number;
  lastSeenAt: Date | null;
}

export interface DispatchConfig {
  radiusKm: number;
  maxCandidates: number;
}

/**
 * Reads and validates dispatch configuration.
 *
 * The 5 km radius is an implementation default,
 * not a radius specified by the challenge.
 */
export function getDispatchConfig(): DispatchConfig {
  const radiusKm = Number(
    process.env.DISPATCH_RADIUS_KM ??
      DEFAULT_DISPATCH_RADIUS_KM,
  );

  const maxCandidates = Number(
    process.env.DISPATCH_MAX_CANDIDATES ??
      DEFAULT_MAX_CANDIDATES,
  );

  if (
    !Number.isFinite(radiusKm) ||
    radiusKm <= 0 ||
    radiusKm > 100
  ) {
    throw new DispatchServiceError(
      "DISPATCH_RADIUS_KM must be greater than 0 and at most 100",
      500,
    );
  }

  if (
    !Number.isInteger(maxCandidates) ||
    maxCandidates < 1 ||
    maxCandidates > 500
  ) {
    throw new DispatchServiceError(
      "DISPATCH_MAX_CANDIDATES must be an integer between 1 and 500",
      500,
    );
  }

  return { radiusKm, maxCandidates };
}

/**
 * Converts Redis GEOSEARCH WITHDIST output into
 * a predictable candidate structure.
 */
export function parseGeoSearchResults(
  result: unknown,
): GeoCandidate[] {
  if (!Array.isArray(result)) {
    return [];
  }

  const candidates: GeoCandidate[] = [];

  for (const row of result) {
    if (!Array.isArray(row) || row.length < 2) {
      continue;
    }

    const riderId = String(row[0]);
    const distanceKm = Number(row[1]);

    if (
      riderId.length === 0 ||
      !Number.isFinite(distanceKm) ||
      distanceKm < 0
    ) {
      continue;
    }

    candidates.push({ riderId, distanceKm });
  }

  return candidates;
}

/**
 * Applies PostgreSQL eligibility checks to the Redis
 * nearest-first candidate list without losing its order.
 */
export function rankEligibleRiders(
  geoCandidates: GeoCandidate[],
  riders: RiderCapacityRecord[],
): DispatchCandidate[] {
  const riderById = new Map(
    riders.map((rider) => [rider.id, rider]),
  );

  const eligible: DispatchCandidate[] = [];

  for (const candidate of geoCandidates) {
    const rider = riderById.get(candidate.riderId);

    if (!rider || !rider.lastSeenAt) {
      continue;
    }

    if (rider.activeOrders >= rider.capacity) {
      continue;
    }

    eligible.push({
      riderId: rider.id,
      distanceKm: candidate.distanceKm,
      capacity: rider.capacity,
      activeOrders: rider.activeOrders,
      availableSlots: rider.capacity - rider.activeOrders,
      lastSeenAt: rider.lastSeenAt,
    });
  }

  return eligible;
}

/**
 * Finds nearby riders for a READY order.
 *
 * Redis GEO is used for fast spatial discovery.
 * PostgreSQL remains authoritative for:
 * - order status and payment
 * - rider availability
 * - rider capacity
 * - GPS freshness
 *
 * This function only discovers candidates. It does NOT
 * reserve a rider or create an assignment. Those operations
 * must be revalidated atomically during offer acceptance.
 */
export async function findEligibleRidersForOrder(
  orderId: string,
): Promise<DispatchCandidate[]> {
  const config = getDispatchConfig();

  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      status: true,
      payment: {
        select: {
          status: true,
        },
      },
      restaurant: {
        select: {
          latitude: true,
          longitude: true,
          isActive: true,
        },
      },
    },
  });

  if (!order) {
    throw new DispatchServiceError("Order not found", 404);
  }

  if (order.status !== "READY") {
    throw new DispatchServiceError(
      "Only READY orders can be dispatched",
      409,
    );
  }

  if (order.payment?.status !== "SUCCEEDED") {
    throw new DispatchServiceError(
      "Order payment has not succeeded",
      409,
    );
  }

  if (!order.restaurant.isActive) {
    throw new DispatchServiceError(
      "Restaurant is currently inactive",
      409,
    );
  }

  await ensureRedisConnection();

  const geoResult = await redis.call(
    "GEOSEARCH",
    RIDER_GEO_KEY,
    "FROMLONLAT",
    String(order.restaurant.longitude),
    String(order.restaurant.latitude),
    "BYRADIUS",
    String(config.radiusKm),
    "km",
    "ASC",
    "WITHDIST",
    "COUNT",
    String(config.maxCandidates),
  );

  const geoCandidates = parseGeoSearchResults(geoResult);

  if (geoCandidates.length === 0) {
    return [];
  }

  const now = new Date();
  const freshnessCutoff = new Date(
    now.getTime() - RIDER_OFFLINE_THRESHOLD_MS,
  );

  const candidateIds = geoCandidates.map(
    (candidate) => candidate.riderId,
  );

  const riders = await prisma.rider.findMany({
    where: {
      id: {
        in: candidateIds,
      },
      isAvailable: true,
      lastSeenAt: {
        gte: freshnessCutoff,
        lte: now,
      },
    },
    select: {
      id: true,
      capacity: true,
      activeOrders: true,
      lastSeenAt: true,
    },
  });

  return rankEligibleRiders(geoCandidates, riders);
}
