import { Request, Response } from "express";
import { ZodError } from "zod";
import { supportQuestionSchema } from "./support.schemas";
import { answerSupportQuestion } from "./support.service";

export async function askSupport(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const parsed = supportQuestionSchema.safeParse(req.body);

    if (!parsed.success) {
      res.status(400).json({
        success: false,
        message: "Invalid support request",
        errors: parsed.error.flatten(),
      });
      return;
    }

    if (!req.user?.id) {
      res.status(401).json({
        success: false,
        message: "Authentication required",
      });
      return;
    }

    const result = await answerSupportQuestion({
      orderId: parsed.data.orderId,
      customerId: req.user.id,
      question: parsed.data.question,
    });

    res.status(200).json({
      success: true,
      message: "Support response generated",
      data: result,
    });
  } catch (error) {
    if (error instanceof ZodError) {
      res.status(400).json({
        success: false,
        message: "Invalid support request",
      });
      return;
    }

    const statusCode =
      typeof error === "object" &&
      error !== null &&
      "statusCode" in error &&
      typeof error.statusCode === "number"
        ? error.statusCode
        : 500;

    res.status(statusCode).json({
      success: false,
      message:
        statusCode === 404
          ? "Order not found"
          : "Unable to process support request",
    });
  }
}