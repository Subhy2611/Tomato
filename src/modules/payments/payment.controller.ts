
import type { Request, Response } from "express";

import { paymentWebhookSchema } from "./payment.schemas";
import {
  PaymentServiceError,
  processPaymentWebhook,
} from "./payment.service";

export async function paymentWebhookController(
  req: Request,
  res: Response,
) {
  try {
    if (!Buffer.isBuffer(req.body)) {
      return res.status(400).json({
        success: false,
        message: "Invalid webhook request body",
      });
    }

    const rawBody: Buffer = req.body;

    let parsedJson: unknown;

    try {
      parsedJson = JSON.parse(rawBody.toString("utf8"));
    } catch {
      return res.status(400).json({
        success: false,
        message: "Webhook body contains invalid JSON",
      });
    }

    const parsedBody = paymentWebhookSchema.safeParse(parsedJson);

    if (!parsedBody.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid payment webhook payload",
        errors: parsedBody.error.issues,
      });
    }

    const result = await processPaymentWebhook(
      parsedBody.data,
      rawBody,
    );

    return res.status(200).json({
      success: true,
      message: result.duplicate
        ? "Payment event already processed"
        : "Payment processed successfully",
      payment: {
        eventId: result.eventId,
        orderId: result.orderId,
        status: result.paymentStatus,
        duplicate: result.duplicate,
      },
    });
  } catch (error) {
    if (error instanceof PaymentServiceError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }

    console.error("Payment webhook processing error:", error);

    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
}
