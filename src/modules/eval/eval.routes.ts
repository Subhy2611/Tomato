
import { Router, type Request, type Response } from "express";
import { randomBytes, randomUUID } from "crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { UserRole } from "@prisma/client";
import { z } from "zod";

import { prisma } from "../../database/prisma";
import {
  redis,
  ensureRedisConnection,
} from "../../config/redis";

const router = Router();

const RIDER_GEO_KEY = "tomato:riders:geo";
const RIDER_GEO_FRESHNESS_KEY = "tomato:riders:geo:freshness";

const JWT_SECRET = process.env.JWT_SECRET;
const JWT_EXPIRES_IN = Number(process.env.JWT_EXPIRES_IN || 3600);

if (!JWT_SECRET || JWT_SECRET.length < 32) {
  throw new Error("JWT_SECRET must contain at least 32 characters");
}

if (!Number.isSafeInteger(JWT_EXPIRES_IN) || JWT_EXPIRES_IN <= 0) {
  throw new Error("JWT_EXPIRES_IN must be a positive integer");
}

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500),
  restaurants: z.number().int().min(0).max(500),
  customers: z.number().int().min(0).max(500),

  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }).strict(),

  rider_capacity: z.number().int().min(1).max(100),
}).strict().refine(
  (input) =>
    input.riders + input.restaurants + input.customers <= 500,
  {
    message: "A maximum of 500 actors can be created per request",
  },
);

type ActorToken = {
  id: string;
  token: string;
};

function createToken(userId: string, role: UserRole): string {
  return jwt.sign(
    { sub: userId, role },
    JWT_SECRET!,
    { expiresIn: JWT_EXPIRES_IN },
  );
}

function createEmail(role: string): string {
  return `eval-${role}-${randomUUID()}@tomato.local`;
}

async function createPasswordHash(): Promise<string> {
  const password = randomBytes(32).toString("hex");
  return bcrypt.hash(password, 12);
}

router.post("/actors", async (req: Request, res: Response) => {
  // Disabled by default. Do not expose evaluator actor creation
  // unless the deployment explicitly enables it.
  if (process.env.ENABLE_EVAL_ENDPOINT !== "true") {
    return res.status(404).json({
      success: false,
      message: "Endpoint not found",
    });
  }

  const parsed = evalActorsSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      message: "Invalid evaluator actor request",
      errors: parsed.error.issues.map((issue) => ({
        field: issue.path.join("."),
        message: issue.message,
      })),
    });
  }

  const input = parsed.data;
  const now = new Date();
  const nowTimestamp = now.getTime();

  const riders = Array.from(
    { length: input.riders },
    () => ({
      id: randomUUID(),
      userId: randomUUID(),
      email: createEmail("rider"),
      passwordHash: "",
    }),
  );

  const restaurants = Array.from(
    { length: input.restaurants },
    () => ({
      id: randomUUID(),
      userId: randomUUID(),
      email: createEmail("restaurant"),
      passwordHash: "",
    }),
  );

  const customers = Array.from(
    { length: input.customers },
    () => ({
      id: randomUUID(),
      email: createEmail("customer"),
      passwordHash: "",
    }),
  );

  try {
    // Generate independent, inaccessible passwords for the
    // evaluator-created accounts.
    const allActors = [
      ...riders.map((actor) => ({ actor, role: "rider" })),
      ...restaurants.map((actor) => ({ actor, role: "restaurant" })),
      ...customers.map((actor) => ({ actor, role: "customer" })),
    ];

    await Promise.all(
      allActors.map(async ({ actor }) => {
        actor.passwordHash = await createPasswordHash();
      }),
    );

    // Register evaluator riders in both Redis indexes.
    if (riders.length > 0) {
      await ensureRedisConnection();

      const pipeline = redis.pipeline();

      for (const rider of riders) {
        pipeline.geoadd(
          RIDER_GEO_KEY,
          input.near.lng,
          input.near.lat,
          rider.id,
        );

        pipeline.zadd(
          RIDER_GEO_FRESHNESS_KEY,
          nowTimestamp,
          rider.id,
        );
      }

      const results = await pipeline.exec();

      if (!results || results.some(([error]) => error !== null)) {
        throw new Error(
          "Could not seed evaluator riders in Redis",
        );
      }
    }

    try {
      await prisma.$transaction(async (tx) => {
        for (const rider of riders) {
          await tx.user.create({
            data: {
              id: rider.userId,
              name: "Evaluator Rider",
              email: rider.email,
              passwordHash: rider.passwordHash,
              role: UserRole.RIDER,
            },
          });

          await tx.rider.create({
            data: {
              id: rider.id,
              userId: rider.userId,
              capacity: input.rider_capacity,
              activeOrders: 0,
              isAvailable: true,
              lastSeenAt: now,
              locations: {
                create: {
                  latitude: input.near.lat,
                  longitude: input.near.lng,
                  recordedAt: now,
                },
              },
            },
          });
        }

        for (const restaurant of restaurants) {
          await tx.user.create({
            data: {
              id: restaurant.userId,
              name: "Evaluator Restaurant",
              email: restaurant.email,
              passwordHash: restaurant.passwordHash,
              role: UserRole.RESTAURANT,
            },
          });

          await tx.restaurant.create({
            data: {
              id: restaurant.id,
              userId: restaurant.userId,
              name: "Evaluator Restaurant",
              latitude: input.near.lat,
              longitude: input.near.lng,
              isActive: true,
            },
          });
        }

        for (const customer of customers) {
          await tx.user.create({
            data: {
              id: customer.id,
              name: "Evaluator Customer",
              email: customer.email,
              passwordHash: customer.passwordHash,
              role: UserRole.CUSTOMER,
            },
          });
        }
      });
    } catch (error) {
      // Remove both Redis entries if database creation fails.
      if (riders.length > 0 && redis.status === "ready") {
        await redis
          .pipeline()
          .zrem(
            RIDER_GEO_KEY,
            ...riders.map((rider) => rider.id),
          )
          .zrem(
            RIDER_GEO_FRESHNESS_KEY,
            ...riders.map((rider) => rider.id),
          )
          .exec()
          .catch((cleanupError) => {
            console.error(
              "Evaluator Redis cleanup failed:",
              cleanupError,
            );
          });
      }

      throw error;
    }

    const response = {
      riders: riders.map((rider): ActorToken => ({
        id: rider.id,
        token: createToken(rider.userId, UserRole.RIDER),
      })).map((actor) => ({
        ...actor,
        capacity: input.rider_capacity,
      })),

      restaurants: restaurants.map((restaurant): ActorToken => ({
        id: restaurant.id,
        token: createToken(
          restaurant.userId,
          UserRole.RESTAURANT,
        ),
      })),

      customers: customers.map((customer): ActorToken => ({
        id: customer.id,
        token: createToken(
          customer.id,
          UserRole.CUSTOMER,
        ),
      })),
    };

    return res.status(201).json(response);
  } catch (error) {
    console.error("Evaluator actor creation failed:", error);

    return res.status(500).json({
      success: false,
      message: "Could not create evaluator actors",
    });
  }
});

export default router;
