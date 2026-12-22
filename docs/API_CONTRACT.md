# Tomato Live — API Contract

## 1. Overview

This document defines the initial API contract for Tomato Live, an order dispatch and live tracking backend.

**Base URL:** `/api`

**Content-Type:** `application/json`

**Authentication:** JWT Bearer token, except where explicitly stated otherwise.

All API responses use a consistent JSON structure.

## 2. Standard Response Format

### Success

```json
{
  "success": true,
  "message": "Operation completed successfully",
  "data": {}
}
```

### Error

```json
{
  "success": false,
  "message": "A descriptive error message",
  "error": {
    "code": "VALIDATION_ERROR",
    "details": []
  }
}
```

## 3. Authentication

Protected endpoints require:

`Authorization: Bearer <JWT_TOKEN>`

Roles:

- CUSTOMER
- RESTAURANT
- RIDER
- ADMIN

## 4. Order Management

### 4.1 Create Order

**Endpoint:** `POST /api/orders`

**Access:** CUSTOMER

**Required header:**

`Idempotency-Key: <unique-client-generated-key>`

**Request body:**

```json
{
  "restaurantId": "restaurant-uuid",
  "deliveryLat": 23.6739,
  "deliveryLng": 86.9524,
  "items": [
    {
      "name": "Chicken Biryani",
      "quantity": 2,
      "unitPrice": 250
    }
  ]
}
```

**Processing rules:**

1. Validate the request and authenticated customer.
2. Verify that the restaurant exists and is active.
3. Calculate the total on the backend using item quantities and unit prices.
4. Never trust a client-supplied total.
5. Create the order with status `PLACED`.
6. Create its payment record with status `PENDING`.
7. Store the request hash and response against the idempotency key.
8. Return the original result for an identical retry.
9. Reject reuse of the same key with a different request payload.

**Important pricing limitation:** The challenge does not specify a menu catalogue or trusted pricing API. Item prices are therefore treated as mock checkout quotes for this challenge. The backend calculates totals and stores price snapshots, but this does not provide production-grade price verification.

**Success response:** `201 Created`

```json
{
  "success": true,
  "message": "Order created successfully",
  "data": {
    "id": "order-uuid",
    "status": "PLACED",
    "total": "500.00"
  }
}
```

### 4.2 Update Order Status

**Endpoint:** `POST /api/orders/:id/status`

**Access:** RESTAURANT, ADMIN

**Request body:**

```json
{
  "status": "READY"
}
```

Allowed forward transitions:

`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`

Rules:

- Only legal forward transitions are allowed.
- `ACCEPTED` requires successful payment.
- Only the owning restaurant may update its orders.
- `READY` triggers asynchronous dispatch through the queue.
- Cancellation is allowed only according to the defined cancellation policy.
- Repeated or concurrent transitions must not create duplicate side effects.

## 5. Retrieve Order

**Endpoint:** `GET /api/orders/:id`

**Access:** CUSTOMER, RESTAURANT, RIDER, ADMIN, subject to resource ownership.

**Response includes:**

- Order ID
- Current status
- Total
- Payment status
- Relevant delivery information

Customers must only access their own orders.

## 6. Payment Webhook

**Endpoint:** `POST /api/payments/webhook`

**Authentication:** HMAC signature verification.

**Required header format:**

`X-Signature: <unix_seconds>,v1=<hex_signature>`

**Example request:**

```json
{
  "id": "event-id",
  "type": "payment.succeeded",
  "data": {
    "order_id": "order-uuid",
    "amount": 500
  }
}
```

Rules:

- Verify the signature using the exact raw request body.
- Use HMAC-SHA256 over the timestamp and raw body as specified by the challenge.
- Reject invalid and stale signatures.
- Reject replayed or duplicate events.
- Verify the order and payment amount.
- Process each provider event idempotently.
- On successful payment, update payment status to `SUCCEEDED` and permit the order to transition to `ACCEPTED`.
- Payment failure must never allow dispatch.

## 7. Order Tracking

**Endpoint:** `GET /api/orders/:id/track`

**Access:** Authenticated customer with order ownership.

**Transport:** Server-Sent Events (SSE).

The connection provides:

- Current order status.
- Rider location updates.
- Updated ETA.
- Relevant delivery events.

Clients should be able to reconnect and retrieve the latest state.

## 8. Idempotency Rules

For order creation:

- Same key + same request payload: return the original result.
- Same key + different request payload: return `409 Conflict`.
- Concurrent requests with the same key must not create duplicate orders.
- Idempotency records and order creation must be transactionally consistent.

## 9. Order State Machine

| Current state | Allowed next state |
|---|---|
| PLACED | ACCEPTED, CANCELLED |
| ACCEPTED | READY, CANCELLED |
| READY | PICKED_UP |
| PICKED_UP | DELIVERED |
| DELIVERED | None |
| CANCELLED | None |

Payment must succeed before acceptance.

A cancellation must not bypass the defined business rules or release an active rider assignment incorrectly.

## 10. Error Status Codes

| HTTP status | Meaning |
|---|---|
| 400 | Invalid request |
| 401 | Authentication required or invalid |
| 403 | Insufficient permissions |
| 404 | Resource not found |
| 409 | Idempotency conflict or invalid state transition |
| 422 | Business rule violation |
| 500 | Unexpected server error |

## 11. Implementation Notes

- PostgreSQL is the source of truth.
- Redis and BullMQ handle asynchronous dispatch workloads.
- Order creation and idempotency must use database transactions.
- Dispatch must never run inside the order HTTP request.
- Payment processing must be independent and idempotent.
- All timestamps are stored in UTC.
- API behaviour must remain consistent under retries and concurrent requests.

This contract is an implementation decision where the challenge brief does not prescribe exact request and response fields. Required endpoint paths and evaluator-facing response fields must remain unchanged.