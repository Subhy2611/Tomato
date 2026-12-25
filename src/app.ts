
import express from "express";

import authRoutes from "./modules/auth/auth.routes";
import riderRoutes from "./modules/riders/rider.routes";
import orderRoutes from "./modules/orders/order.routes";
import paymentRoutes from "./modules/payments/payment.routes";
import evalRoutes from "./modules/eval/eval.routes";
import supportRoutes from "./modules/support/support.routes";

const app = express();

// Payment webhook must receive raw bytes before JSON parsing.
app.use(
  "/api/payments/webhook",
  express.raw({
    type: "application/json",
    limit: "64kb",
  }),
  paymentRoutes,
);

// Parse JSON bodies for the remaining APIs.
app.use(express.json());

app.get("/health", (_req, res) => {
  res.status(200).json({
    success: true,
    message: "Tomato Live API is running",
  });
});

// API routes
app.use("/api/auth", authRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/riders", riderRoutes);
app.use("/api/eval", evalRoutes);
app.use("/api/support", supportRoutes);

// Return a consistent response for unknown routes.
app.use((_req, res) => {
  res.status(404).json({
    success: false,
    message: "Route not found",
    error: {
      code: "NOT_FOUND",
      details: [],
    },
  });
});

// Central error handler.
app.use(
  (
    err: unknown,
    _req: express.Request,
    res: express.Response,
    _next: express.NextFunction,
  ) => {
    const error = err as {
      type?: string;
    };

    if (error.type === "entity.parse.failed") {
      return res.status(400).json({
        success: false,
        message: "Malformed JSON request body",
        error: {
          code: "INVALID_JSON",
          details: [],
        },
      });
    }

    if (error.type === "entity.too.large") {
      return res.status(413).json({
        success: false,
        message: "Request body is too large",
        error: {
          code: "PAYLOAD_TOO_LARGE",
          details: [],
        },
      });
    }

    console.error("Unhandled API error:", err);

    return res.status(500).json({
      success: false,
      message: "Internal server error",
      error: {
        code: "INTERNAL_SERVER_ERROR",
        details: [],
      },
    });
  },
);

export default app;
