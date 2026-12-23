
import { z } from "zod";

export const updateAvailabilitySchema = z
  .object({
    isAvailable: z.boolean(),
  })
  .strict();

export type UpdateAvailabilityInput = z.infer<
  typeof updateAvailabilitySchema
>;

const coordinateSchema = {
  latitude: z.number().finite().min(-90).max(90).optional(),
  longitude: z.number().finite().min(-180).max(180).optional(),
  lat: z.number().finite().min(-90).max(90).optional(),
  lng: z.number().finite().min(-180).max(180).optional(),
};

/**
 * Accepts both the challenge's lat/lng naming and
 * the existing latitude/longitude naming.
 *
 * The service always receives canonical latitude/longitude.
 */
export const updateRiderLocationSchema = z
  .object({
    ...coordinateSchema,
    recordedAt: z
      .iso
      .datetime({ offset: true })
      .optional()
      .default(() => new Date().toISOString()),
  })
  .strict()
  .superRefine((value, ctx) => {
    const hasLatitude = value.latitude !== undefined;
    const hasLongitude = value.longitude !== undefined;
    const hasLat = value.lat !== undefined;
    const hasLng = value.lng !== undefined;

    if (
      hasLatitude !== hasLongitude ||
      hasLat !== hasLng ||
      (!hasLatitude && !hasLat)
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          "Provide either a complete latitude/longitude pair or a complete lat/lng pair",
      });
    }

    if (
      value.latitude !== undefined &&
      value.lat !== undefined &&
      value.latitude !== value.lat
    ) {
      ctx.addIssue({
        code: "custom",
        message: "latitude and lat must match when both are provided",
      });
    }

    if (
      value.longitude !== undefined &&
      value.lng !== undefined &&
      value.longitude !== value.lng
    ) {
      ctx.addIssue({
        code: "custom",
        message: "longitude and lng must match when both are provided",
      });
    }
  })
  .transform((value) => ({
    latitude: value.latitude ?? value.lat!,
    longitude: value.longitude ?? value.lng!,
    recordedAt: value.recordedAt,
  }));

export type UpdateRiderLocationInput = z.infer<
  typeof updateRiderLocationSchema
>;
