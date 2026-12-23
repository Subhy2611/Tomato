-- Ensure an order can have only one pending dispatch offer.
CREATE UNIQUE INDEX "DispatchOffer_one_pending_per_order_idx"
ON "DispatchOffer" ("orderId")
WHERE "status" = 'PENDING';
