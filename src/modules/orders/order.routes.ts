
import { Router } from "express";
import { UserRole } from "@prisma/client";

import { authenticate, authorize } from "../auth/auth.middleware";

import {
  createOrderController,
  updateOrderStatusController,
  getOrderController,
} from "./order.controller";

const router = Router();

router.post(
  "/",
  authenticate,
  authorize(UserRole.CUSTOMER),
  createOrderController,
);

router.get(
  "/:id",
  authenticate,
  authorize(
    UserRole.CUSTOMER,
    UserRole.RESTAURANT,
    UserRole.RIDER,
    UserRole.ADMIN,
  ),
  getOrderController,
);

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
