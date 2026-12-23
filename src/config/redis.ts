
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
