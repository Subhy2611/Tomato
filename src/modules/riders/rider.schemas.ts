import { z } from "zod";

export const updateAvailabilitySchema = z
  .object({
    isAvailable: z.boolean(),
  })
  .strict();

export type UpdateAvailabilityInput = z.infer<
  typeof updateAvailabilitySchema
>;