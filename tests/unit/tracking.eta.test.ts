
import { describe, expect, it } from "vitest";

import {
  calculateDeliveryEta,
  type Coordinates,
} from "../../src/modules/tracking/tracking.eta";

describe("Tracking ETA — M5", () => {
  const now = new Date("2026-12-25T00:00:00.000Z");

  it("calculates zero distance when rider and destination are identical", () => {
    const coordinates: Coordinates = {
      latitude: 23.6739,
      longitude: 86.9524,
    };

    const result = calculateDeliveryEta(
      coordinates,
      coordinates,
      now,
    );

    expect(result.straightLineDistanceMeters).toBe(0);
    expect(result.estimatedRoadDistanceMeters).toBe(0);
    expect(result.estimatedMinutes).toBe(0);
    expect(result.estimatedArrivalAt).toBe(now.toISOString());
    expect(result.method).toBe("HAVERSINE_ESTIMATE");
  });

  it("calculates distance and ETA for a known latitude difference", () => {
    const result = calculateDeliveryEta(
      { latitude: 0, longitude: 0 },
      { latitude: 1, longitude: 0 },
      now,
    );

    expect(result.straightLineDistanceMeters).toBeCloseTo(
      111194.9,
      0,
    );

    expect(result.estimatedRoadDistanceMeters).toBeCloseTo(
      144553.4,
      0,
    );

    expect(result.estimatedMinutes).toBe(434);

    expect(result.estimatedArrivalAt).toBe(
      new Date(now.getTime() + 434 * 60_000).toISOString(),
    );
  });

  it("handles movement across the international date line", () => {
    const result = calculateDeliveryEta(
      { latitude: 0, longitude: 179 },
      { latitude: 0, longitude: -179 },
      now,
    );

    expect(result.straightLineDistanceMeters).toBeGreaterThan(
      200_000,
    );

    expect(result.straightLineDistanceMeters).toBeLessThan(
      230_000,
    );

    expect(result.estimatedMinutes).toBeGreaterThan(0);
  });

  it("handles coordinates at the poles", () => {
    const result = calculateDeliveryEta(
      { latitude: 90, longitude: 0 },
      { latitude: 90, longitude: 180 },
      now,
    );

    expect(result.straightLineDistanceMeters).toBe(0);
    expect(result.estimatedRoadDistanceMeters).toBe(0);
    expect(result.estimatedMinutes).toBe(0);
  });

  it.each([
    [
      "latitude below minimum",
      { latitude: -91, longitude: 0 },
    ],
    [
      "latitude above maximum",
      { latitude: 91, longitude: 0 },
    ],
    [
      "longitude below minimum",
      { latitude: 0, longitude: -181 },
    ],
    [
      "longitude above maximum",
      { latitude: 0, longitude: 181 },
    ],
    [
      "NaN latitude",
      { latitude: Number.NaN, longitude: 0 },
    ],
    [
      "infinite longitude",
      {
        latitude: 0,
        longitude: Number.POSITIVE_INFINITY,
      },
    ],
  ])(
    "rejects invalid rider coordinates: %s",
    (_label, rider) => {
      expect(() =>
        calculateDeliveryEta(
          rider as Coordinates,
          { latitude: 0, longitude: 0 },
          now,
        ),
      ).toThrow("Invalid rider coordinates");
    },
  );

  it("rejects invalid destination coordinates", () => {
    expect(() =>
      calculateDeliveryEta(
        { latitude: 0, longitude: 0 },
        { latitude: 91, longitude: 0 },
        now,
      ),
    ).toThrow("Invalid destination coordinates");
  });

  it("rejects an invalid reference date", () => {
    expect(() =>
      calculateDeliveryEta(
        { latitude: 0, longitude: 0 },
        { latitude: 1, longitude: 1 },
        new Date("invalid"),
      ),
    ).toThrow("Invalid ETA reference time");
  });
});
