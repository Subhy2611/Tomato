import { UserRole } from "@prisma/client";
import { getOrderById } from "../orders/order.service";
import { getTrackingSnapshot } from "../tracking/tracking.service";

export async function getCustomerOrderContext(
  orderId: string,
  customerId: string,
) {
  const [order, tracking] = await Promise.all([
    getOrderById(orderId, customerId, UserRole.CUSTOMER),
    getTrackingSnapshot(orderId, customerId),
  ]);

  return {
    order,
    tracking,
  };
}