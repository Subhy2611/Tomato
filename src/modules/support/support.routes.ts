import { Router } from "express";
import { UserRole } from "@prisma/client";
import { authenticate, authorize } from "../auth/auth.middleware";
import { askSupport } from "./support.controller";

const router = Router();

router.post(
  "/ask",
  authenticate,
  authorize(UserRole.CUSTOMER),
  askSupport,
);

export default router;