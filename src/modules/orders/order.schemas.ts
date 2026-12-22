
import { z } from "zod";

const orderItemSchema = z
  .object({
    name: z.string().trim().min(1).max(120),

    quantity: z
      .number()
      .int()
      .min(1)
      .max(50),

    unitPrice: z
      .number()
      .positive()
      .max(100000)
      .refine(
        (value) =>
          Math.abs(value * 100 - Math.round(value * 100)) < 1e-8,
        "Unit price cannot have more than two decimal places",
      ),
  })
  .strict();

export const createOrderSchema = z
  .object({
    restaurantId: z.string().uuid(),

    deliveryLat: z
      .number()
      .min(-90)
      .max(90),

    deliveryLng: z
      .number()
      .min(-180)
      .max(180),

    items: z
      .array(orderItemSchema)
      .min(1)
      .max(50),
  })
  .strict();

export type CreateOrderInput = z.infer<
  typeof createOrderSchema
>;
