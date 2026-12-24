
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

import { prisma } from "../../src/database/prisma";
import {
  getTrackingSnapshot,
  TrackingServiceError,
} from "../../src/modules/tracking/tracking.service";

vi.mock("../../src/database/prisma", () => ({
  prisma: {
    order: {
      findFirst: vi.fn(),
    },
  },
}));

describe("Tracking Service — M5", () => {
  const now = new Date("2026-12-25T10:00:00.000Z");

  const latestLocation = {
    latitude: 23.6739,
    longitude: 86.9524,
    recordedAt: new Date(now.getTime() - 10_000),
  };

  const createOrder = (overrides: Record<string, unknown> = {}) => ({
    id: "11111111-1111-4111-8111-111111111111",
    status: "PICKED_UP",
    deliveryLat: 23.685,
    deliveryLng: 86.96,
    updatedAt: now,
    assignment: {
      status: "ACTIVE",
      rider: {
        id: "22222222-2222-4222-8222-222222222222",
        locations: [latestLocation],
      },
    },
    ...overrides,
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const mockOrder = (order: unknown) => {
    vi.mocked(prisma.order.findFirst).mockResolvedValue(
      order as never,
    );
  };

  it("returns the tracking snapshot for the correct customer", async () => {
    mockOrder(createOrder());

    const result = await getTrackingSnapshot(
      "11111111-1111-4111-8111-111111111111",
      "customer-1",
    );

    expect(prisma.order.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "11111111-1111-4111-8111-111111111111",
          customerId: "customer-1",
        },
      }),
    );

    expect(result.orderId).toBe(
      "11111111-1111-4111-8111-111111111111",
    );

    expect(result.orderStatus).toBe("PICKED_UP");
    expect(result.rider?.id).toBe(
      "22222222-2222-4222-8222-222222222222",
    );
  });

  it("returns the latest rider location and calculates ETA when online", async () => {
    mockOrder(createOrder());

    const result = await getTrackingSnapshot(
      "11111111-1111-4111-8111-111111111111",
      "customer-1",
    );

    expect(result.rider?.location).toEqual({
      ...latestLocation,
      online: true,
    });

    expect(result.rider?.eta).not.toBeNull();
    expect(result.rider?.eta?.estimatedMinutes).toBeGreaterThanOrEqual(0);
  });

  it("marks the rider offline when the latest location is older than 60 seconds", async () => {
    mockOrder(
      createOrder({
        assignment: {
          status: "ACTIVE",
          rider: {
            id: "22222222-2222-4222-8222-222222222222",
            locations: [
              {
                ...latestLocation,
                recordedAt: new Date(now.getTime() - 61_000),
              },
            ],
          },
        },
      }),
    );

    const result = await getTrackingSnapshot(
      "11111111-1111-4111-8111-111111111111",
      "customer-1",
    );

    expect(result.rider?.location?.online).toBe(false);
    expect(result.rider?.eta).toBeNull();
  });

  it("treats a location exactly 60 seconds old as online", async () => {
    mockOrder(
      createOrder({
        assignment: {
          status: "ACTIVE",
          rider: {
            id: "22222222-2222-4222-8222-222222222222",
            locations: [
              {
                ...latestLocation,
                recordedAt: new Date(now.getTime() - 60_000),
              },
            ],
          },
        },
      }),
    );

    const result = await getTrackingSnapshot(
      "11111111-1111-4111-8111-111111111111",
      "customer-1",
    );

    expect(result.rider?.location?.online).toBe(true);
    expect(result.rider?.eta).not.toBeNull();
  });

  it("does not calculate ETA when no rider location exists", async () => {
    mockOrder(
      createOrder({
        assignment: {
          status: "ACTIVE",
          rider: {
            id: "22222222-2222-4222-8222-222222222222",
            locations: [],
          },
        },
      }),
    );

    const result = await getTrackingSnapshot(
      "11111111-1111-4111-8111-111111111111",
      "customer-1",
    );

    expect(result.rider?.location).toBeNull();
    expect(result.rider?.eta).toBeNull();
  });

  it("returns null rider data when the order has no assignment", async () => {
    mockOrder(createOrder({ assignment: null }));

    const result = await getTrackingSnapshot(
      "11111111-1111-4111-8111-111111111111",
      "customer-1",
    );

    expect(result.rider).toBeNull();
  });

  it("rejects tracking requests for orders not belonging to the customer", async () => {
    mockOrder(null);

    await expect(
      getTrackingSnapshot(
        "11111111-1111-4111-8111-111111111111",
        "another-customer",
      ),
    ).rejects.toMatchObject({
      message: "Order not found",
      statusCode: 404,
    });
  });

  it("does not calculate ETA for a future-dated rider location", async () => {
    mockOrder(
      createOrder({
        assignment: {
          status: "ACTIVE",
          rider: {
            id: "22222222-2222-4222-8222-222222222222",
            locations: [
              {
                ...latestLocation,
                recordedAt: new Date(now.getTime() + 5_000),
              },
            ],
          },
        },
      }),
    );

    const result = await getTrackingSnapshot(
      "11111111-1111-4111-8111-111111111111",
      "customer-1",
    );

    expect(result.rider?.location?.online).toBe(false);
    expect(result.rider?.eta).toBeNull();
  });
});
