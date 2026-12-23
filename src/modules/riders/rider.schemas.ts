
import { z } from "zod";

export const updateAvailabilitySchema = z
  .object({
    isAvailable: z.boolean(),
  })
  .strict();

export type UpdateAvailabilityInput = z.infer<
  typeof updateAvailabilitySchema
>;

/**
 * Validates rider GPS location updates.
 *
 * recordedAt represents the time at which the GPS position
 * was captured by the rider's device.
 */
export const updateRiderLocationSchema = z
  .object({
    latitude: z.number().finite().min(-90).max(90),
    longitude: z.number().finite().min(-180).max(180),
    recordedAt: z.iso.datetime({ offset: true }),
  })
  .strict();

export type UpdateRiderLocationInput = z.infer<
  typeof updateRiderLocationSchema
>;
