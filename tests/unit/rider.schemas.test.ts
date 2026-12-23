
import { describe, expect, it } from "vitest";

import {
  updateRiderLocationSchema,
} from "../../src/modules/riders/rider.schemas";

describe("Rider location schema", () => {
  const recordedAt = "2026-12-24T10:00:00.000Z";

  it("accepts the challenge's lat/lng format", () => {
    const result = updateRiderLocationSchema.safeParse({
      lat: 23.6739,
      lng: 86.9524,
      recordedAt,
    });

    expect(result.success).toBe(true);

    if (result.success) {
      expect(result.data.latitude).toBe(23.6739);
      expect(result.data.longitude).toBe(86.9524);
    }
  });

  it("accepts latitude/longitude format", () => {
    const result = updateRiderLocationSchema.safeParse({
      latitude: 23.6739,
      longitude: 86.9524,
      recordedAt,
    });

    expect(result.success).toBe(true);
  });

  it("defaults recordedAt when omitted", () => {
    const before = Date.now();

    const result = updateRiderLocationSchema.safeParse({
      lat: 23.6739,
      lng: 86.9524,
    });

    const after = Date.now();

    expect(result.success).toBe(true);

    if (result.success) {
      const timestamp = new Date(result.data.recordedAt).getTime();

      expect(timestamp).toBeGreaterThanOrEqual(before);
      expect(timestamp).toBeLessThanOrEqual(after);
    }
  });

  it("rejects incomplete coordinate pairs", () => {
    expect(
      updateRiderLocationSchema.safeParse({
        lat: 23.6739,
      }).success,
    ).toBe(false);

    expect(
      updateRiderLocationSchema.safeParse({
        latitude: 23.6739,
        longitude: undefined,
      }).success,
    ).toBe(false);
  });

  it("rejects conflicting coordinate aliases", () => {
    const result = updateRiderLocationSchema.safeParse({
      latitude: 23.6739,
      longitude: 86.9524,
      lat: 23.7,
      lng: 86.9524,
      recordedAt,
    });

    expect(result.success).toBe(false);
  });

  it("rejects unknown fields", () => {
    const result = updateRiderLocationSchema.safeParse({
      lat: 23.6739,
      lng: 86.9524,
      recordedAt,
      extra: true,
    });

    expect(result.success).toBe(false);
  });

  it("rejects coordinates outside valid ranges", () => {
    expect(
      updateRiderLocationSchema.safeParse({
        lat: 91,
        lng: 86.9524,
        recordedAt,
      }).success,
    ).toBe(false);

    expect(
      updateRiderLocationSchema.safeParse({
        lat: 23.6739,
        lng: 181,
        recordedAt,
      }).success,
    ).toBe(false);
  });
});
