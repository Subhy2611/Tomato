import { Router } from "express";
import { UserRole } from "@prisma/client";

import {
  authenticate,
  authorize,
} from "../auth/auth.middleware";

import {
  getRiderProfileController,
  updateRiderAvailabilityController,
} from "./rider.controller";

const router = Router();

router.use(
  authenticate,
  authorize(UserRole.RIDER),
);

router.get(
  "/me",
  getRiderProfileController,
);

router.patch(
  "/me/availability",
  updateRiderAvailabilityController,
);

export default router;