
import { redis, ensureRedisConnection } from "../../config/redis";

export type TrackingEventType =
  | "LOCATION_UPDATED"
  | "ORDER_STATUS_UPDATED";

export interface TrackingEvent<T = unknown> {
  orderId: string;
  type: TrackingEventType;
  data: T;
  occurredAt: string;
}

type TrackingListener = (event: TrackingEvent) => void;

const CHANNEL_PREFIX = "tomato:tracking:order:";

const listeners = new Map<string, Set<TrackingListener>>();
const channelOperations = new Map<string, Promise<void>>();
const subscribedChannels = new Set<string>();

const subscriber = redis.duplicate();

let subscriberConnectionPromise: Promise<void> | null = null;
let subscriberClosed = false;

function getChannel(orderId: string): string {
  return `${CHANNEL_PREFIX}${orderId}`;
}

async function ensureSubscriberConnection(): Promise<void> {
  if (subscriberClosed) {
    throw new Error("Tracking subscriber has been closed");
  }

  if (subscriber.status === "ready") {
    return;
  }

  if (!subscriberConnectionPromise) {
    subscriberConnectionPromise = (async () => {
      if (subscriber.status === "wait") {
        await subscriber.connect();
        return;
      }

      await new Promise<void>((resolve, reject) => {
        const onReady = () => {
          subscriber.off("error", onError);
          resolve();
        };

        const onError = (error: Error) => {
          subscriber.off("ready", onReady);
          reject(error);
        };

        subscriber.once("ready", onReady);
        subscriber.once("error", onError);
      });
    })().finally(() => {
      subscriberConnectionPromise = null;
    });
  }

  await subscriberConnectionPromise;
}

subscriber.on("error", (error) => {
  console.error("Tracking Redis subscriber error:", error);
});

subscriber.on("message", (channel, message) => {
  const channelListeners = listeners.get(channel);

  if (!channelListeners?.size) {
    return;
  }

  let event: TrackingEvent;

  try {
    event = JSON.parse(message) as TrackingEvent;
  } catch (error) {
    console.error("Invalid tracking event received:", error);
    return;
  }

  for (const listener of channelListeners) {
    try {
      listener(event);
    } catch (error) {
      console.error("Tracking listener failed:", error);
    }
  }
});

/**
 * Serialises SUBSCRIBE and UNSUBSCRIBE operations per channel.
 * This prevents an old unsubscribe from racing with a new subscribe.
 */
function enqueueChannelOperation(
  channel: string,
  operation: () => Promise<void>,
): Promise<void> {
  const previous =
    channelOperations.get(channel) ?? Promise.resolve();

  const current = previous
    .catch(() => undefined)
    .then(operation);

  channelOperations.set(channel, current);

  const clearOperation = () => {
    if (channelOperations.get(channel) === current) {
      channelOperations.delete(channel);
    }
  };

  void current.then(clearOperation, clearOperation);

  return current;
}

/**
 * Publishes a tracking event to all application instances
 * currently subscribed to this order's tracking channel.
 */
export async function publishTrackingEvent<T>(
  orderId: string,
  type: TrackingEventType,
  data: T,
): Promise<void> {
  await ensureRedisConnection();

  const event: TrackingEvent<T> = {
    orderId,
    type,
    data,
    occurredAt: new Date().toISOString(),
  };

  await redis.publish(
    getChannel(orderId),
    JSON.stringify(event),
  );
}

/**
 * Registers a local listener for one order.
 * Redis subscription is shared between listeners on this instance.
 */
export async function subscribeToOrderTracking(
  orderId: string,
  listener: TrackingListener,
): Promise<() => Promise<void>> {
  if (subscriberClosed) {
    throw new Error("Tracking subscriber has been closed");
  }

  const channel = getChannel(orderId);

  let channelListeners = listeners.get(channel);

  if (!channelListeners) {
    channelListeners = new Set<TrackingListener>();
    listeners.set(channel, channelListeners);
  }

  channelListeners.add(listener);

  try {
    await ensureSubscriberConnection();

    await enqueueChannelOperation(channel, async () => {
      if (subscriberClosed) {
        throw new Error("Tracking subscriber has been closed");
      }

      // Another listener may have disconnected while we waited.
      if (!listeners.get(channel)?.size) {
        return;
      }

      if (!subscribedChannels.has(channel)) {
        await subscriber.subscribe(channel);
        subscribedChannels.add(channel);
      }
    });
  } catch (error) {
    const currentListeners = listeners.get(channel);

    currentListeners?.delete(listener);

    if (currentListeners?.size === 0) {
      listeners.delete(channel);
    }

    throw error;
  }

  let unsubscribed = false;

  return async () => {
    if (unsubscribed) {
      return;
    }

    unsubscribed = true;

    const currentListeners = listeners.get(channel);

    if (!currentListeners) {
      return;
    }

    currentListeners.delete(listener);

    if (currentListeners.size > 0) {
      return;
    }

    listeners.delete(channel);

    await enqueueChannelOperation(channel, async () => {
      // A new listener may have arrived while this operation waited.
      if (listeners.get(channel)?.size) {
        return;
      }

      if (!subscribedChannels.has(channel)) {
        return;
      }

      if (subscriber.status !== "ready") {
        subscribedChannels.delete(channel);
        return;
      }

      await subscriber.unsubscribe(channel);
      subscribedChannels.delete(channel);
    }).catch((error) => {
      console.error(
        `Failed to unsubscribe from tracking channel ${channel}:`,
        error,
      );
    });
  };
}

/**
 * Closes the dedicated tracking subscriber during application shutdown.
 */
export async function closeTrackingEvents(): Promise<void> {
  if (subscriberClosed) {
    return;
  }

  subscriberClosed = true;
  listeners.clear();

  await Promise.allSettled([
    ...(subscriberConnectionPromise
      ? [subscriberConnectionPromise]
      : []),
    ...channelOperations.values(),
  ]);

  channelOperations.clear();
  subscribedChannels.clear();

  if (subscriber.status === "ready") {
    await subscriber.quit();
  } else {
    subscriber.disconnect();
  }
}
