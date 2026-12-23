
import type { Request, Response } from "express";
import { z } from "zod";

import {
  OrderServiceError,
  createOrder,
  updateOrderStatus,
  getOrderById,
} from "./order.service";

import { createOrderSchema } from "./order.schemas";
import { updateOrderStatusSchema } from "./order-status.schemas";

const uuidSchema = z.string().uuid();

export async function createOrderController(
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

    if (req.user.role !== "CUSTOMER") {
      return res.status(403).json({
        success: false,
        message: "Only customers can create orders",
      });
    }

    const idempotencyKey = req.get("Idempotency-Key");

    if (!idempotencyKey) {
      return res.status(400).json({
        success: false,
        message: "Idempotency-Key header is required",
      });
    }

    const parsedBody = createOrderSchema.safeParse(req.body);

    if (!parsedBody.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid order request",
        errors: parsedBody.error.issues,
      });
    }

    const order = await createOrder(
      req.user.id,
      idempotencyKey,
      parsedBody.data,
    );

    return res.status(201).json({
      success: true,
      message: "Order created successfully",
      data: order,
      order,
    });
  } catch (error) {
    if (error instanceof OrderServiceError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }

    console.error("Create order error:", error);

    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
}

export async function updateOrderStatusController(
  req: Request,
  res: Response,
) {
  try {
    const orderId = req.params.id;

    if (
      typeof orderId !== "string" ||
      !uuidSchema.safeParse(orderId).success
    ) {
      return res.status(400).json({
        success: false,
        message: "A valid order ID is required",
      });
    }

    const parsedBody = updateOrderStatusSchema.safeParse(req.body);

    if (!parsedBody.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid order status request",
        errors: parsedBody.error.issues,
      });
    }

    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const result = await updateOrderStatus(
      orderId,
      req.user.id,
      req.user.role,
      parsedBody.data,
    );

    return res.status(200).json({
      success: true,
      message: "Order status updated successfully",
      data: result,
      order: result,
    });
  } catch (error) {
    if (error instanceof OrderServiceError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }

    console.error("Update order status error:", error);

    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
}

export async function getOrderController(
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

    const parsedId = uuidSchema.safeParse(req.params.id);

    if (!parsedId.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid order ID",
      });
    }

    const order = await getOrderById(
      parsedId.data,
      req.user.id,
      req.user.role,
    );

    return res.status(200).json({
      success: true,
      message: "Order retrieved successfully",
      data: order,
      order,
    });
  } catch (error) {
    if (error instanceof OrderServiceError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }

    console.error("Get order error:", error);

    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
}
