
import { z } from "zod";

export const paymentWebhookSchema = z
  .object({
    id: z.string().trim().min(1).max(255),

    type: z.literal("payment.succeeded"),

    data: z
      .object({
        order_id: z.string().uuid(),

        amount: z
          .number()
          .finite()
          .positive()
          .max(99_999_999.99)
          .refine(
            (value) =>
              Math.abs(value * 100 - Math.round(value * 100)) < 1e-8,
            "Payment amount cannot have more than two decimal places",
          ),
      })
      .strict(),
  })
  .strict();

export type PaymentWebhookInput = z.infer<
  typeof paymentWebhookSchema
>;
