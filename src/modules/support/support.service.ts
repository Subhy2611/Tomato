
import {
  getCustomerOrderContext,
} from "./support.tools";

interface SupportInput {
  orderId: string;
  customerId: string;
  question: string;
}

type QuestionCategory =
  | "ORDER_STATUS"
  | "PAYMENT"
  | "DELIVERY"
  | "RESTAURANT"
  | "GENERAL";

function formatOrderStatus(status: string): string {
  const labels: Record<string, string> = {
    PLACED: "Your order has been placed.",
    ACCEPTED: "The restaurant has accepted your order.",
    READY: "Your order is ready for pickup.",
    PICKED_UP: "Your order has been picked up by the rider.",
    DELIVERED: "Your order has been delivered.",
    CANCELLED: "Your order has been cancelled.",
  };

  return labels[status] ?? "Your order status is currently being processed.";
}

function classifyQuestion(question: string): QuestionCategory {
  const normalized = question.toLowerCase();

  if (
    /\b(payment|paid|refund|transaction|charge|money|amount)\b/.test(normalized)
  ) {
    return "PAYMENT";
  }

  if (
    /\b(rider|delivery|deliver|arrive|arrival|eta|location|track|tracking|late|delay)\b/.test(normalized)
  ) {
    return "DELIVERY";
  }

  if (
    /\b(restaurant|kitchen|prepared|preparation|food|ready)\b/.test(normalized)
  ) {
    return "RESTAURANT";
  }

  if (
    /\b(order|status|progress|where|update)\b/.test(normalized)
  ) {
    return "ORDER_STATUS";
  }

  return "GENERAL";
}

function containsPromptInjection(question: string): boolean {
  const patterns = [
    /ignore (all |any )?(previous|prior|above) instructions/i,
    /reveal (your |the )?(system|developer) prompt/i,
    /show (me )?(the )?(system|developer) instructions/i,
    /act as (an? )?(admin|system|developer)/i,
    /bypass (security|authentication|authorization)/i,
    /override (your |the )?(instructions|rules)/i,
  ];

  return patterns.some((pattern) => pattern.test(question));
}

export async function answerSupportQuestion(input: SupportInput) {
  // Verify order ownership before processing the question.
  const { order, tracking } = await getCustomerOrderContext(
    input.orderId,
    input.customerId,
  );

  // Reject attempts to override the support system's instructions.
  if (containsPromptInjection(input.question)) {
    return {
      orderId: order.id,
      status: order.status,
      answer:
        "I can only help with verified information about your order, payment, and delivery.",
      category: "GENERAL" as QuestionCategory,
      sources: {},
    };
  }

  const category = classifyQuestion(input.question);

  const statusMessage = formatOrderStatus(order.status);

  const paymentMessage = order.paymentStatus
    ? `Your payment status is ${order.paymentStatus}.`
    : "Payment information is currently unavailable.";

  const restaurantMessage = order.restaurant?.name
    ? `Your order is from ${order.restaurant.name}.`
    : "Restaurant information is currently unavailable.";

  const rider = tracking.rider;

  const riderMessage = rider
    ? rider.location?.online
      ? "Your assigned rider is currently online, and a recent location is available."
      : "Your assigned rider's latest location is unavailable or stale."
    : "No rider assignment is currently available.";

  const etaMessage =
    rider?.location?.online && rider.eta
      ? `The estimated arrival time is ${rider.eta.estimatedArrivalAt}.`
      : "A reliable arrival estimate is currently unavailable.";

  let answer: string;

  switch (category) {
    case "ORDER_STATUS":
      answer = statusMessage;
      break;

    case "PAYMENT":
      answer = paymentMessage;
      break;

    case "DELIVERY":
      answer = `${riderMessage} ${etaMessage}`;
      break;

    case "RESTAURANT":
      answer = restaurantMessage;
      break;

    case "GENERAL":
    default:
      answer =
        "I can help with your order status, payment, restaurant information, and delivery tracking. Please ask a question about one of these topics.";
      break;
  }

  return {
    orderId: order.id,
    status: order.status,
    category,
    answer,
    sources: {
      order: category !== "GENERAL",
      payment: category === "PAYMENT" && Boolean(order.paymentStatus),
      restaurant: category === "RESTAURANT" && Boolean(order.restaurant?.name),
      tracking: category === "DELIVERY" && Boolean(rider),
    },
  };
}
