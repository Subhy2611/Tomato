
import Redis, { type RedisOptions } from "ioredis";

const redisUrl = process.env.REDIS_URL;

const redisHost = process.env.REDIS_HOST || "127.0.0.1";
const redisPort = Number(process.env.REDIS_PORT || 6379);
const redisPassword = process.env.REDIS_PASSWORD || undefined;

if (!Number.isInteger(redisPort) || redisPort < 1 || redisPort > 65535) {
  throw new Error("REDIS_PORT must be a valid TCP port");
}

const baseRedisOptions: RedisOptions = {
  lazyConnect: true,
  enableReadyCheck: true,
  maxRetriesPerRequest: 2,
  retryStrategy(times) {
    return Math.min(times * 200, 2000);
  },
};

/**
 * Creates a Redis connection using either a hosted Redis URL
 * or the existing local host/port/password configuration.
 *
 * rediss:// URLs enable TLS through ioredis.
 */
function createRedisConnection(options: RedisOptions): Redis {
  if (redisUrl) {
    return new Redis(redisUrl, options);
  }

  return new Redis({
    ...options,
    host: redisHost,
    port: redisPort,
    password: redisPassword,
  });
}

/**
 * Shared application Redis connection.
 */
export const redis = createRedisConnection(baseRedisOptions);

let connectionPromise: Promise<void> | null = null;

/**
 * Ensures the shared Redis connection is ready.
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
 * BullMQ requires maxRetriesPerRequest to be null.
 */
export function createBullMQRedisConnection(): Redis {
  return createRedisConnection({
    ...baseRedisOptions,
    maxRetriesPerRequest: null,
  });
}
