
import { createHash } from "node:crypto";
import {
  Prisma,
  PaymentStatus,
} from "@prisma/client";

import { prisma } from "../../database/prisma";
import type { PaymentWebhookInput } from "./payment.schemas";

export class PaymentServiceError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
  ) {
    super(message);
    this.name = "PaymentServiceError";
  }
}

export interface ProcessPaymentResult {
  eventId: string;
  orderId: string;
  paymentStatus: PaymentStatus;
  duplicate: boolean;
}

const MAX_TRANSACTION_RETRIES = 3;

function isPrismaError(
  error: unknown,
  code: string,
): error is Prisma.PrismaClientKnownRequestError {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === code
  );
}

async function findProcessedEvent(
  eventId: string,
  payloadHash: string,
): Promise<ProcessPaymentResult | null> {
  const existingEvent = await prisma.paymentEvent.findUnique({
    where: {
      providerEventId: eventId,
    },
    include: {
      payment: {
        select: {
          orderId: true,
          status: true,
        },
      },
    },
  });

  if (!existingEvent) {
    return null;
  }

  if (existingEvent.payloadHash !== payloadHash) {
    throw new PaymentServiceError(
      "Webhook event ID was reused with a different payload",
      409,
    );
  }

  return {
    eventId,
    orderId: existingEvent.payment.orderId,
    paymentStatus: existingEvent.payment.status,
    duplicate: true,
  };
}

export async function processPaymentWebhook(
  input: PaymentWebhookInput,
  rawBody: Buffer,
): Promise<ProcessPaymentResult> {
  const payloadHash = createHash("sha256")
    .update(rawBody)
    .digest("hex");

  // Fast path for already processed events.
  const existingResult = await findProcessedEvent(
    input.id,
    payloadHash,
  );

  if (existingResult) {
    return existingResult;
  }

  for (
    let attempt = 1;
    attempt <= MAX_TRANSACTION_RETRIES;
    attempt++
  ) {
    try {
      return await prisma.$transaction(
        async (tx) => {
          // Check again inside the transaction to avoid duplicate effects.
          const existingEvent = await tx.paymentEvent.findUnique({
            where: {
              providerEventId: input.id,
            },
            include: {
              payment: {
                select: {
                  orderId: true,
                  status: true,
                },
              },
            },
          });

          if (existingEvent) {
            if (existingEvent.payloadHash !== payloadHash) {
              throw new PaymentServiceError(
                "Webhook event ID was reused with a different payload",
                409,
              );
            }

            return {
              eventId: input.id,
              orderId: existingEvent.payment.orderId,
              paymentStatus: existingEvent.payment.status,
              duplicate: true,
            };
          }

          const payment = await tx.payment.findUnique({
            where: {
              orderId: input.data.order_id,
            },
            select: {
              id: true,
              orderId: true,
              amount: true,
              status: true,
            },
          });

          if (!payment) {
            throw new PaymentServiceError(
              "Payment record not found",
              404,
            );
          }

          const receivedAmount = new Prisma.Decimal(
            input.data.amount,
          );

          if (!payment.amount.equals(receivedAmount)) {
            throw new PaymentServiceError(
              "Payment amount does not match the order",
              400,
            );
          }

          if (payment.status !== PaymentStatus.PENDING) {
            throw new PaymentServiceError(
              "Payment is not pending and cannot be processed",
              409,
            );
          }

          // Record the event and update payment atomically.
          await tx.paymentEvent.create({
            data: {
              paymentId: payment.id,
              providerEventId: input.id,
              eventType: input.type,
              payloadHash,
            },
          });

          await tx.payment.update({
            where: {
              id: payment.id,
            },
            data: {
              status: PaymentStatus.SUCCEEDED,
            },
          });

          return {
            eventId: input.id,
            orderId: payment.orderId,
            paymentStatus: PaymentStatus.SUCCEEDED,
            duplicate: false,
          };
        },
        {
          maxWait: 10_000,
          timeout: 15_000,
          isolationLevel:
            Prisma.TransactionIsolationLevel.Serializable,
        },
      );
    } catch (error) {
      if (error instanceof PaymentServiceError) {
        throw error;
      }

      // A concurrent request may have inserted the same event.
      if (isPrismaError(error, "P2002")) {
        const duplicateResult = await findProcessedEvent(
          input.id,
          payloadHash,
        );

        if (duplicateResult) {
          return duplicateResult;
        }

        throw new PaymentServiceError(
          "Payment event conflicted with another request. Please retry.",
          409,
        );
      }

      // Retry serialization conflicts with bounded attempts.
      if (isPrismaError(error, "P2034")) {
        if (attempt < MAX_TRANSACTION_RETRIES) {
          continue;
        }

        throw new PaymentServiceError(
          "Payment processing conflicted with another request. Please retry.",
          409,
        );
      }

      throw error;
    }
  }

  throw new PaymentServiceError(
    "Could not process payment webhook",
    409,
  );
}
