
import { Router } from "express";

import {
  verifyPaymentWebhookSignature,
} from "./payment.middleware";

import {
  paymentWebhookController,
} from "./payment.controller";

const router = Router();

router.post(
  "/",
  verifyPaymentWebhookSignature,
  paymentWebhookController,
);

export default router;
