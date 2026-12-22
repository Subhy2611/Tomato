
import { Router } from "express";

import {
  registerController,
  loginController,
} from "./auth.controller";

import { authenticate } from "./auth.middleware";

const router = Router();

router.post("/register", registerController);
router.post("/login", loginController);

router.get("/me", authenticate, (req, res) => {
  return res.status(200).json({
    success: true,
    message: "Authentication successful",
    user: req.user,
  });
});

export default router;
