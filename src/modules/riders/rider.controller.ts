
import type { Request, Response } from "express";

import {
  RiderServiceError,
  getRiderProfile,
  updateRiderAvailability,
  updateRiderLocation,
  getRiderOffers,
  acceptRiderOffer,
  rejectRiderOffer,
} from "./rider.service";

import {
  updateAvailabilitySchema,
  updateRiderLocationSchema,
} from "./rider.schemas";

export async function getRiderProfileController(
  req: Request,
  res: Response,
) {
  try {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const rider = await getRiderProfile(req.user.id);

    return res.status(200).json({
      success: true,
      message: "Rider profile retrieved successfully",
      rider,
    });
  } catch (error) {
    if (error instanceof RiderServiceError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }

    console.error("Get rider profile error:", error);

    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
}

export async function updateRiderAvailabilityController(
  req: Request,
  res: Response,
) {
  try {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const parsedBody = updateAvailabilitySchema.safeParse(req.body);

    if (!parsedBody.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid availability request",
        errors: parsedBody.error.issues,
      });
    }

    const rider = await updateRiderAvailability(
      req.user.id,
      parsedBody.data,
    );

    return res.status(200).json({
      success: true,
      message: "Rider availability updated successfully",
      rider,
    });
  } catch (error) {
    if (error instanceof RiderServiceError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }

    console.error("Update rider availability error:", error);

    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
}

export async function updateRiderLocationController(
  req: Request<{ id: string }>,
  res: Response,
) {
  try {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const parsedBody = updateRiderLocationSchema.safeParse(req.body);

    if (!parsedBody.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid GPS location request",
        errors: parsedBody.error.issues,
      });
    }

    const rider = await updateRiderLocation(
      req.user.id,
      req.params.id,
      parsedBody.data,
    );

    return res.status(200).json({
      success: true,
      message: "Rider location updated successfully",
      rider,
    });
  } catch (error) {
    if (error instanceof RiderServiceError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }

    console.error("Update rider location error:", error);

    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
}

export async function getRiderOffersController(
  req: Request<{ id: string }>,
  res: Response,
) {
  try {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const offers = await getRiderOffers(
      req.user.id,
      req.params.id,
    );

    return res.status(200).json({
      success: true,
      offers,
    });
  } catch (error) {
    if (error instanceof RiderServiceError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }

    console.error("Get rider offers error:", error);

    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
}

export async function acceptRiderOfferController(
  req: Request<{ id: string; offerId: string }>,
  res: Response,
) {
  try {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const result = await acceptRiderOffer(
      req.user.id,
      req.params.id,
      req.params.offerId,
    );

    return res.status(200).json({
      success: true,
      message: "Offer accepted successfully",
      ...result,
    });
  } catch (error) {
    if (error instanceof RiderServiceError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }

    console.error("Accept rider offer error:", error);

    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
}

export async function rejectRiderOfferController(
  req: Request<{ id: string; offerId: string }>,
  res: Response,
) {
  try {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const result = await rejectRiderOffer(
      req.user.id,
      req.params.id,
      req.params.offerId,
    );

    return res.status(200).json({
      success: true,
      message: "Offer rejected successfully",
      ...result,
    });
  } catch (error) {
    if (error instanceof RiderServiceError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }

    console.error("Reject rider offer error:", error);

    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
}
