
import express from "express";

import authRoutes from "./modules/auth/auth.routes";
import orderRoutes from "./modules/orders/order.routes";

const app = express();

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
