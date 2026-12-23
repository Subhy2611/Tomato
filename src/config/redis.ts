
import Redis, { type RedisOptions } from "ioredis";

const redisHost = process.env.REDIS_HOST || "127.0.0.1";
const redisPort = Number(process.env.REDIS_PORT || 6379);
const redisPassword = process.env.REDIS_PASSWORD || undefined;

if (!Number.isInteger(redisPort) || redisPort < 1 || redisPort > 65535) {
  throw new Error("REDIS_PORT must be a valid TCP port");
}

const baseRedisOptions: RedisOptions = {
  host: redisHost,
  port: redisPort,
  password: redisPassword,
  lazyConnect: true,
  enableReadyCheck: true,
  maxRetriesPerRequest: 2,
  retryStrategy(times) {
    return Math.min(times * 200, 2000);
  },
};

/**
 * Shared application Redis connection.
 * Used for GEO operations and other application-level Redis commands.
 */
export const redis = new Redis(baseRedisOptions);

let connectionPromise: Promise<void> | null = null;

/**
 * Ensures the shared Redis connection is ready.
 * Concurrent callers reuse the same connection attempt.
 */
export async function ensureRedisConnection(): Promise<void> {
  if (redis.status === "ready") {
    return;
  }

  if (!connectionPromise) {
    connectionPromise = (async () => {
      if (redis.status === "wait") {
        await redis.connect();
        return;
      }

      if (redis.status === "end") {
        throw new Error("Redis connection has been closed.");
      }

      await new Promise<void>((resolve, reject) => {
        const onReady = () => {
          redis.off("error", onError);
          resolve();
        };

        const onError = (error: Error) => {
          redis.off("ready", onReady);
          reject(error);
        };

        redis.once("ready", onReady);
        redis.once("error", onError);
      });
    })().finally(() => {
      connectionPromise = null;
    });
  }

  await connectionPromise;
}

/**
 * Creates an independent Redis connection for BullMQ.
 * BullMQ workers require maxRetriesPerRequest to be null.
 */
export function createBullMQRedisConnection() {
  return new Redis({
    ...baseRedisOptions,
    maxRetriesPerRequest: null,
  });
}
