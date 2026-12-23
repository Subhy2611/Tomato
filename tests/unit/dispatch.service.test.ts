
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DispatchServiceError,
  getDispatchConfig,
  parseGeoSearchResults,
  rankEligibleRiders,
} from "../../src/modules/dispatch/dispatch.service";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Dispatch Service - M4.1", () => {
  describe("getDispatchConfig", () => {
    it("uses the default 5 km radius and 50 candidates", () => {
      vi.stubEnv("DISPATCH_RADIUS_KM", "");
      vi.stubEnv("DISPATCH_MAX_CANDIDATES", "");

      // Empty strings are treated as explicit values by Number(),
      // so remove them to test the actual defaults.
      vi.unstubAllEnvs();

      const config = getDispatchConfig();

      expect(config).toEqual({
        radiusKm: 5,
        maxCandidates: 50,
      });
    });

    it("accepts valid custom configuration", () => {
      vi.stubEnv("DISPATCH_RADIUS_KM", "8");
      vi.stubEnv("DISPATCH_MAX_CANDIDATES", "100");

      expect(getDispatchConfig()).toEqual({
        radiusKm: 8,
        maxCandidates: 100,
      });
    });

    it("rejects an invalid dispatch radius", () => {
      vi.stubEnv("DISPATCH_RADIUS_KM", "-2");

      expect(() => getDispatchConfig()).toThrow(
        DispatchServiceError,
      );
    });

    it("rejects an invalid candidate limit", () => {
      vi.stubEnv("DISPATCH_MAX_CANDIDATES", "0");

      expect(() => getDispatchConfig()).toThrow(
        DispatchServiceError,
      );
    });
  });

  describe("parseGeoSearchResults", () => {
    it("parses Redis GEOSEARCH results", () => {
      const result = [
        ["rider-near", "0.35"],
        ["rider-far", "1.20"],
      ];

      expect(parseGeoSearchResults(result)).toEqual([
        {
          riderId: "rider-near",
          distanceKm: 0.35,
        },
        {
          riderId: "rider-far",
          distanceKm: 1.2,
        },
      ]);
    });

    it("returns an empty array for malformed results", () => {
      expect(parseGeoSearchResults(null)).toEqual([]);
      expect(parseGeoSearchResults("invalid")).toEqual([]);
    });

    it("ignores malformed individual rows", () => {
      const result = [
        ["rider-valid", "0.4"],
        ["rider-invalid", "not-a-number"],
        ["", "0.5"],
        ["rider-negative", "-1"],
        ["incomplete"],
      ];

      expect(parseGeoSearchResults(result)).toEqual([
        {
          riderId: "rider-valid",
          distanceKm: 0.4,
        },
      ]);
    });
  });

  describe("rankEligibleRiders", () => {
    const now = new Date();

    it("returns eligible riders in nearest-first order", () => {
      const candidates = [
        { riderId: "rider-near", distanceKm: 0.3 },
        { riderId: "rider-middle", distanceKm: 1.2 },
        { riderId: "rider-far", distanceKm: 2.5 },
      ];

      const riders = [
        {
          id: "rider-far",
          capacity: 2,
          activeOrders: 0,
          lastSeenAt: now,
        },
        {
          id: "rider-near",
          capacity: 2,
          activeOrders: 0,
          lastSeenAt: now,
        },
        {
          id: "rider-middle",
          capacity: 3,
          activeOrders: 1,
          lastSeenAt: now,
        },
      ];

      const result = rankEligibleRiders(
        candidates,
        riders,
      );

      expect(result.map((rider) => rider.riderId)).toEqual([
        "rider-near",
        "rider-middle",
        "rider-far",
      ]);

      expect(result[1].availableSlots).toBe(2);
    });

    it("excludes riders who have reached capacity", () => {
      const result = rankEligibleRiders(
        [
          { riderId: "full-rider", distanceKm: 0.2 },
          { riderId: "free-rider", distanceKm: 0.5 },
        ],
        [
          {
            id: "full-rider",
            capacity: 2,
            activeOrders: 2,
            lastSeenAt: now,
          },
          {
            id: "free-rider",
            capacity: 2,
            activeOrders: 1,
            lastSeenAt: now,
          },
        ],
      );

      expect(result).toHaveLength(1);
      expect(result[0].riderId).toBe("free-rider");
      expect(result[0].availableSlots).toBe(1);
    });

    it("excludes riders missing from PostgreSQL results", () => {
      const result = rankEligibleRiders(
        [
          { riderId: "redis-only-rider", distanceKm: 0.1 },
        ],
        [],
      );

      expect(result).toEqual([]);
    });

    it("excludes riders without a last-seen timestamp", () => {
      const result = rankEligibleRiders(
        [
          { riderId: "offline-rider", distanceKm: 0.2 },
        ],
        [
          {
            id: "offline-rider",
            capacity: 2,
            activeOrders: 0,
            lastSeenAt: null,
          },
        ],
      );

      expect(result).toEqual([]);
    });
  });
});
