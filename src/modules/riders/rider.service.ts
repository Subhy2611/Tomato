import { prisma } from "../../database/prisma";
import type { UpdateAvailabilityInput } from "./rider.schemas";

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