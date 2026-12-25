import { z } from "zod";

export const supportQuestionSchema = z
  .object({
    orderId: z.string().uuid(),
    question: z
      .string()
      .trim()
      .min(3, "Question must contain at least 3 characters")
      .max(1000, "Question cannot exceed 1000 characters"),
  })
  .strict();

export type SupportQuestionInput = z.infer<
  typeof supportQuestionSchema
>;