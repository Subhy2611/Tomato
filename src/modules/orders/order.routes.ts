import { Router } from "express";
import { UserRole } from "@prisma/client";

import { authenticate, authorize } from "../auth/auth.middleware";

import {
  createOrderController,
  updateOrderStatusController,
} from "./order.controller";

const router = Router();

// Customer creates an order.
router.post(
  "/",
  authenticate,
  authorize(UserRole.CUSTOMER),
  createOrderController,
);

// Restaurant, assigned rider, or admin updates order status.
router.post(
  "/:id/status",
  authenticate,
  authorize(
    UserRole.RESTAURANT,
    UserRole.RIDER,
    UserRole.ADMIN,
  ),
  updateOrderStatusController,
);

export default router;