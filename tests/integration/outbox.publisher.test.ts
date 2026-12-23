
import { randomUUID } from "node:crypto";

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const { enqueueDispatchJobMock } = vi.hoisted(() => ({
  enqueueDispatchJobMock: vi.fn(),
}));

vi.mock("../../src/queues/dispatch.queue", () => ({
  enqueueDispatchJob: enqueueDispatchJobMock,
}));

import { prisma } from "../../src/database/prisma";
import { publishPendingOutboxEvents } from "../../src/workers/outbox.publisher";

describe("Outbox Publisher Integration Tests", () => {
  const createdEventIds: string[] = [];

  beforeEach(() => {
    enqueueDispatchJobMock.mockReset();
    enqueueDispatchJobMock.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    if (createdEventIds.length > 0) {
      await prisma.outboxEvent.deleteMany({
        where: {
          id: {
            in: [...createdEventIds],
          },
        },
      });

      createdEventIds.length = 0;
    }
  });

  const createOutboxEvent = async (
    eventType = "ORDER_READY_FOR_DISPATCH",
    status: "PENDING" | "PROCESSING" = "PENDING",
    lockedAt: Date | null = null,
  ) => {
    const event = await prisma.outboxEvent.create({
      data: {
        eventType,
        aggregateId: randomUUID(),
        payload: {
          orderId: randomUUID(),
        },
        status,
        lockedAt,
      },
    });

    createdEventIds.push(event.id);

    return event;
  };

  it("publishes a pending event and marks it PUBLISHED", async () => {
    const event = await createOutboxEvent();

    const result = await publishPendingOutboxEvents();

    expect(result).toMatchObject({
      claimed: 1,
      published: 1,
      failed: 0,
    });

    expect(enqueueDispatchJobMock).toHaveBeenCalledWith({
      outboxEventId: event.id,
      orderId: event.aggregateId,
    });

    const savedEvent = await prisma.outboxEvent.findUnique({
      where: { id: event.id },
    });

    expect(savedEvent?.status).toBe("PUBLISHED");
    expect(savedEvent?.lockedAt).toBeNull();
    expect(savedEvent?.publishedAt).not.toBeNull();
    expect(savedEvent?.attempts).toBe(1);
  });

  it("releases an event when queue publication fails", async () => {
    const event = await createOutboxEvent();

    enqueueDispatchJobMock.mockRejectedValueOnce(
      new Error("Simulated Redis failure"),
    );

    const result = await publishPendingOutboxEvents();

    expect(result).toMatchObject({
      claimed: 1,
      published: 0,
      failed: 1,
    });

    const savedEvent = await prisma.outboxEvent.findUnique({
      where: { id: event.id },
    });

    expect(savedEvent?.status).toBe("PENDING");
    expect(savedEvent?.lockedAt).toBeNull();
    expect(savedEvent?.attempts).toBe(1);
  });

  it("marks unsupported event types as FAILED", async () => {
    const event = await createOutboxEvent(
      "UNKNOWN_EVENT_TYPE",
    );

    const result = await publishPendingOutboxEvents();

    expect(result).toMatchObject({
      claimed: 1,
      published: 0,
      failed: 1,
    });

    expect(enqueueDispatchJobMock).not.toHaveBeenCalled();

    const savedEvent = await prisma.outboxEvent.findUnique({
      where: { id: event.id },
    });

    expect(savedEvent?.status).toBe("FAILED");
    expect(savedEvent?.lockedAt).toBeNull();
  });

  it("reclaims a PROCESSING event with an expired lease", async () => {
    const expiredLease = new Date(Date.now() - 120_000);

    const event = await createOutboxEvent(
      "ORDER_READY_FOR_DISPATCH",
      "PROCESSING",
      expiredLease,
    );

    const result = await publishPendingOutboxEvents();

    expect(result).toMatchObject({
      claimed: 1,
      published: 1,
      failed: 0,
    });

    expect(enqueueDispatchJobMock).toHaveBeenCalledWith({
      outboxEventId: event.id,
      orderId: event.aggregateId,
    });

    const savedEvent = await prisma.outboxEvent.findUnique({
      where: { id: event.id },
    });

    expect(savedEvent?.status).toBe("PUBLISHED");
    expect(savedEvent?.lockedAt).toBeNull();
  });

  it("reclaims a PROCESSING event with a missing lease timestamp", async () => {
    const event = await createOutboxEvent(
      "ORDER_READY_FOR_DISPATCH",
      "PROCESSING",
      null,
    );

    const result = await publishPendingOutboxEvents();

    expect(result).toMatchObject({
      claimed: 1,
      published: 1,
      failed: 0,
    });

    const savedEvent = await prisma.outboxEvent.findUnique({
      where: { id: event.id },
    });

    expect(savedEvent?.status).toBe("PUBLISHED");
  });

  it("prevents concurrent publishers from claiming the same event", async () => {
    const event = await createOutboxEvent();

    const [first, second] = await Promise.all([
      publishPendingOutboxEvents(),
      publishPendingOutboxEvents(),
    ]);

    expect(first.claimed + second.claimed).toBe(1);
    expect(first.published + second.published).toBe(1);
    expect(first.failed + second.failed).toBe(0);

    expect(enqueueDispatchJobMock).toHaveBeenCalledTimes(1);

    const savedEvent = await prisma.outboxEvent.findUnique({
      where: { id: event.id },
    });

    expect(savedEvent?.status).toBe("PUBLISHED");
  });
});
