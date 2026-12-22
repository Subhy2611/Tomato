
import { z } from "zod";

export const updateOrderStatusSchema = z
  .object({
    status: z.enum([
      "ACCEPTED",
      "READY",
      "PICKED_UP",
      "DELIVERED",
      "CANCELLED",
    ]),
  })
  .strict();

export type UpdateOrderStatusInput = z.infer<
  typeof updateOrderStatusSchema
>;
