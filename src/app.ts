
import express from "express";

import authRoutes from "./modules/auth/auth.routes";
import orderRoutes from "./modules/orders/order.routes";
import paymentRoutes from "./modules/payments/payment.routes";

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

// Existing JSON middleware for the remaining APIs.
app.use(express.json());

app.get("/health", (_req, res) => {
  res.status(200).json({
    success: true,
    message: "Tomato Live API is running",
  });
});

app.use("/api/auth", authRoutes);
app.use("/api/orders", orderRoutes);

export default app;
