
import { Router } from "express";
import { UserRole } from "@prisma/client";

import {
  authenticate,
  authorize,
} from "../auth/auth.middleware";

import {
  getRiderProfileController,
  updateRiderAvailabilityController,
  updateRiderLocationController,
  getRiderOffersController,
  acceptRiderOfferController,
  rejectRiderOfferController,
} from "./rider.controller";

const router = Router();

router.use(
  authenticate,
  authorize(UserRole.RIDER),
);

router.get("/me", getRiderProfileController);

router.patch(
  "/me/availability",
  updateRiderAvailabilityController,
);

router.post(
  "/:id/location",
  updateRiderLocationController,
);

router.get(
  "/:id/offers",
  getRiderOffersController,
);

router.post(
  "/:id/offers/:offerId/accept",
  acceptRiderOfferController,
);

router.post(
  "/:id/offers/:offerId/reject",
  rejectRiderOfferController,
);

export default router;
