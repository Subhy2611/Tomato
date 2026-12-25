
import { prisma } from "../../database/prisma";
import { calculateDeliveryEta } from "./tracking.eta";

const RIDER_OFFLINE_THRESHOLD_MS = 60_000;

export class TrackingServiceError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
  ) {
    super(message);
    this.name = "TrackingServiceError";
  }
}

export async function getTrackingSnapshot(
  orderId: string,
  customerId: string,
) {
  const order = await prisma.order.findFirst({
    where: {
      id: orderId,
      customerId,
    },
    select: {
      id: true,
      status: true,
      deliveryLat: true,
      deliveryLng: true,
      updatedAt: true,
      assignment: {
        select: {
          status: true,
          rider: {
            select: {
              id: true,
              locations: {
                orderBy: {
                  recordedAt: "desc",
                },
                take: 1,
                select: {
                  latitude: true,
                  longitude: true,
                  recordedAt: true,
                },
              },
            },
          },
        },
      },
    },
  });

  if (!order) {
    throw new TrackingServiceError("Order not found", 404);
  }

  const hasActiveAssignment =
    order.assignment?.status === "ACTIVE";

  const latestLocation = hasActiveAssignment
    ? order.assignment?.rider.locations[0] ?? null
    : null;

  const locationAgeMs = latestLocation
    ? Date.now() - latestLocation.recordedAt.getTime()
    : null;

  const riderOnline =
    locationAgeMs !== null &&
    locationAgeMs >= 0 &&
    locationAgeMs <= RIDER_OFFLINE_THRESHOLD_MS;

  const eta =
    latestLocation && riderOnline
      ? calculateDeliveryEta(
          {
            latitude: latestLocation.latitude,
            longitude: latestLocation.longitude,
          },
          {
            latitude: order.deliveryLat,
            longitude: order.deliveryLng,
          },
        )
      : null;

  return {
    orderId: order.id,
    orderStatus: order.status,
    rider:
      hasActiveAssignment && order.assignment
        ? {
            id: order.assignment.rider.id,
            location: latestLocation
              ? {
                  latitude: latestLocation.latitude,
                  longitude: latestLocation.longitude,
                  recordedAt: latestLocation.recordedAt,
                  online: riderOnline,
                }
              : null,
            eta,
          }
        : null,
    updatedAt: order.updatedAt,
  };
}
