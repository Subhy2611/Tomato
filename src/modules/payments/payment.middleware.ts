
import {
  createHmac,
  timingSafeEqual,
} from "node:crypto";

import type {
  Request,
  Response,
  NextFunction,
} from "express";

const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET;

if (!WEBHOOK_SECRET || WEBHOOK_SECRET.length < 16) {
  throw new Error("PAYMENT_WEBHOOK_SECRET is missing or invalid");
}

const MAX_TIMESTAMP_AGE_SECONDS = 300;

export function verifyPaymentWebhookSignature(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const signatureHeader = req.get("X-Signature");

  if (!signatureHeader) {
    return res.status(401).json({
      success: false,
      message: "Missing webhook signature",
    });
  }

  if (!Buffer.isBuffer(req.body)) {
    return res.status(400).json({
      success: false,
      message: "Webhook body must contain raw request bytes",
    });
  }

  const match = signatureHeader.match(
    /^t=(\d{10}),v1=([a-fA-F0-9]{64})$/,
  );

  if (!match) {
    return res.status(401).json({
      success: false,
      message: "Invalid webhook signature format",
    });
  }

  const timestamp = Number(match[1]);
  const receivedSignature = Buffer.from(match[2], "hex");

  const currentTimestamp = Math.floor(Date.now() / 1000);

  if (
    !Number.isSafeInteger(timestamp) ||
    Math.abs(currentTimestamp - timestamp) > MAX_TIMESTAMP_AGE_SECONDS
  ) {
    return res.status(401).json({
      success: false,
      message: "Webhook signature has expired",
    });
  }

  const expectedSignature = createHmac(
    "sha256",
    WEBHOOK_SECRET!,
  )
    .update(`${timestamp}.`)
    .update(req.body)
    .digest();

  if (
    receivedSignature.length !== expectedSignature.length ||
    !timingSafeEqual(receivedSignature, expectedSignature)
  ) {
    return res.status(401).json({
      success: false,
      message: "Webhook signature verification failed",
    });
  }

  next();
}
