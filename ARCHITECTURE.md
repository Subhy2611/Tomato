# Tomato Live — System Architecture

## 1. Purpose and Design Goals

Tomato Live is an order dispatch and live delivery tracking backend designed for a single-city food delivery environment.

The challenge workload is approximately 50,000 orders per day. The implementation focuses on:

- Correct order lifecycle management.
- Idempotent order creation.
- Efficient rider discovery.
- Asynchronous dispatch.
- Race-safe rider assignment.
- Rider capacity enforcement.
- Reliable background event processing.
- Real-time customer tracking.
- Secure payment webhook processing.
- Customer support grounded in actual application data.

The primary source of truth is PostgreSQL. Redis and BullMQ support asynchronous processing and real-time event distribution.

## 2. High-Level Architecture

![Tomato Live - High-Level System Architecture](docs/diagrams/system-architecture.png)

The diagram represents logical responsibilities and data flow. It does not imply that each module is deployed as a separate microservice. The application is a modular Node.js backend.

## 3. Technology Choices

| Concern | Technology | Reason |
|---|---|---|
| API runtime | Node.js | Asynchronous I/O for API and event workloads |
| Language | TypeScript | Type safety and maintainable module boundaries |
| HTTP framework | Express | Lightweight routing and middleware |
| Primary database | PostgreSQL | Transactions, constraints and relational integrity |
| Geospatial support | PostGIS | Location-aware rider discovery |
| Data access | Prisma | Typed database access and transaction support |
| Background queue | BullMQ | Retryable asynchronous dispatch jobs |
| Queue and messaging infrastructure | Redis | BullMQ backend and Pub/Sub |
| Authentication | JWT | Authenticated role-based API access |
| Validation | Zod | Runtime request validation |
| Password hashing | bcryptjs | Password hash storage |
| Live updates | Server-Sent Events | Server-to-client tracking updates |
| Testing | Vitest and Supertest | Unit and HTTP integration tests |
| Local infrastructure | Docker Compose | Reproducible PostgreSQL and Redis setup |

## 4. Repository and Module Boundaries

The source code is organised by business responsibility.

| Module | Responsibility |
|---|---|
| `auth` | Login, authentication, role authorization |
| `orders` | Order creation, retrieval and state transitions |
| `riders` | Rider availability, location and offer endpoints |
| `dispatch` | Rider selection, offer lifecycle and assignment |
| `payments` | Webhook verification and payment processing |
| `tracking` | Tracking snapshots, ETA and SSE event delivery |
| `support` | Order-aware customer assistance |
| `eval` | Evaluator actor provisioning |
| `queues` | BullMQ queue configuration |
| `workers` | Dispatch processing and outbox publication |
| `database` | Prisma client and database utilities |
| `config` | Redis configuration |

The Express application is assembled in `src/app.ts`. Runtime startup and resource lifecycle management are handled in `src/server.ts`.

## 5. Database Model

PostgreSQL is the authoritative store for application state.

### 5.1 Identity and ownership

**User**

Stores account identity, email, password hash and role.

Supported roles:

- `CUSTOMER`
- `RESTAURANT`
- `RIDER`
- `ADMIN`

**Restaurant**

Stores restaurant ownership, name, coordinates and active status.

**Rider**

Stores rider ownership, availability, configured capacity and active-order count.

### 5.2 Order and payment entities

**Order**

Stores:

- Customer.
- Restaurant.
- Order status.
- Total and currency.
- Delivery coordinates.
- Creation and update timestamps.

**OrderItem**

Stores item name, quantity and unit price snapshot.

**Payment**

Stores the payment amount, status and provider reference.

**PaymentEvent**

Stores provider event identity, event type and payload hash. The provider event ID is unique to prevent duplicate processing.

### 5.3 Dispatch and tracking entities

**RiderLocation**

Stores rider coordinates and recorded timestamp. The rider and timestamp index supports latest-location lookups.

**DispatchOffer**

Stores order, rider, status, expiry and creation time.

**DeliveryAssignment**

Stores the assigned rider and order, assignment status and completion timestamp.

The order ID is unique, enforcing one assignment record per order.

### 5.4 Reliability entities

**IdempotencyRecord**

Stores the request scope, key, request hash and original response. The scope/key pair is unique.

**OutboxEvent**

Stores event type, aggregate ID, payload, processing status, attempt count, creation time, publication time and lease timestamp.

### 5.5 Important database invariants

- A payment belongs to one order.
- An order has at most one delivery assignment record.
- Provider payment event IDs are unique.
- Idempotency scope/key pairs are unique.
- Rider locations are indexed by rider and recorded time.
- Dispatch offers are indexed by rider/status/expiry and order/status.
- Outbox events are indexed by processing status and creation time.

These constraints complement application-level transactional checks.

## 6. Authentication and Request Processing

Protected API requests pass through authentication and authorization middleware.

The general request path is:

```text
HTTP Request
    ↓
Express Router
    ↓
JWT Authentication
    ↓
Role Authorization
    ↓
Request Validation
    ↓
Controller
    ↓
Service
    ↓
Prisma / Redis / Queue
    ↓
Structured HTTP Response
```

The API uses consistent success and error response structures.

The application also handles malformed JSON and oversized request bodies through centralized error handling.

The payment webhook is deliberately mounted before the general JSON parser so that signature verification can access the original raw body.

## 7. Order Creation and Idempotency

### 7.1 Creation workflow

```mermaid
sequenceDiagram
    participant Client
    participant API
    participant OrderService
    participant PostgreSQL

    Client->>API: POST /api/orders + Idempotency-Key
    API->>API: Authenticate and validate
    API->>OrderService: Create order
    OrderService->>OrderService: Calculate request hash
    OrderService->>PostgreSQL: Check idempotency record
    alt Existing key and matching payload
        PostgreSQL-->>OrderService: Stored response
        OrderService-->>API: Original result
    else New key
        OrderService->>PostgreSQL: Transaction: create order, payment and idempotency record
        PostgreSQL-->>OrderService: Committed result
        OrderService-->>API: Created order
    end
    API-->>Client: Order response
```

### 7.2 Idempotency behaviour

The client supplies an `Idempotency-Key`.

The service associates that key with a request hash and the original response.

Expected behaviour:

| Situation | Expected behaviour |
|---|---|
| Same key, same payload | Return original result |
| Same key, different payload | Reject conflicting reuse |
| Concurrent identical requests | Do not create duplicate orders |
| New key | Process a new order |

The database unique constraint on scope/key protects against duplicate records.

Order creation and idempotency persistence are designed to be transactionally consistent.

### 7.3 Order state machine

```mermaid
stateDiagram-v2
    [*] --> PLACED
    PLACED --> ACCEPTED
    PLACED --> CANCELLED
    ACCEPTED --> READY
    ACCEPTED --> CANCELLED
    READY --> PICKED_UP
    PICKED_UP --> DELIVERED
    DELIVERED --> [*]
    CANCELLED --> [*]
```

The service validates allowed transitions. Payment success is required before acceptance. Restaurant ownership is checked for restaurant-driven status updates.

Invalid transitions must not produce partial side effects.

## 8. Rider Location and Availability

Riders submit location updates through:

`POST /api/riders/:id/location`

Each location record stores:

- Rider ID.
- Latitude.
- Longitude.
- Recorded timestamp.

The challenge expects location pings at approximately five-second intervals.

The application uses a 60-second freshness threshold. A rider with no sufficiently recent location is treated as offline for relevant availability and tracking decisions.

Location history supports latest-position retrieval and dispatch discovery.

The database index on `(riderId, recordedAt)` supports retrieving the most recent location for a rider.

## 9. Asynchronous Dispatch

Dispatch is not performed as a long-running operation inside the order HTTP request.

The application uses:

- PostgreSQL outbox records.
- An outbox publisher.
- Redis.
- BullMQ.
- A dispatch worker.

### 9.1 Dispatch lifecycle

```mermaid
flowchart TD
    A[Order reaches READY] --> B[Persist dispatch outbox event]
    B --> C[Outbox publisher claims event]
    C --> D[Enqueue BullMQ dispatch job]
    D --> E[Dispatch worker processes order]
    E --> F[Find nearby eligible riders]
    F --> G{Eligible rider available?}
    G -->|No| H[Retry / wait according to dispatch policy]
    H --> F
    G -->|Yes| I[Create rider offer]
    I --> J{Offer accepted before expiry?}
    J -->|No| K[Reject / expire offer]
    K --> F
    J -->|Yes| L[Revalidate offer and rider]
    L --> M[Transactional assignment]
    M --> N[Assignment active]
```

### 9.2 Queue configuration

The dispatch queue uses BullMQ with:

- A dedicated queue name.
- A stable job ID based on the outbox event ID.
- Five configured attempts.
- Exponential retry backoff starting at one second.
- Bounded retention for completed and failed jobs.

Using the outbox event ID as the job ID helps avoid duplicate queue entries for the same event.

### 9.3 Rider discovery

The dispatch service considers nearby eligible riders using location and availability information.

Selection is constrained by the configured dispatch radius and rider eligibility rules.

Eligibility includes relevant availability, location freshness and remaining capacity.

### 9.4 Offer lifecycle

Offers are time-bound and expire after 30 seconds.

The dispatch workflow retries with another eligible rider when an offer is rejected or expires.

An acceptance request must revalidate the offer at acceptance time. It must not rely solely on the state observed when the offer was created.

## 10. Assignment and Capacity Concurrency

The core dispatch invariants are:

1. An order must not be assigned to multiple riders.
2. A rider must not exceed configured capacity.
3. An expired offer must not create an assignment.
4. Duplicate acceptance must not create duplicate assignments.
5. Concurrent acceptance requests must preserve the same invariants.

The implementation uses transactional database operations and uniqueness constraints.

The unique `DeliveryAssignment.orderId` constraint provides a database-level safeguard against multiple assignment records for one order.

Rider active-order and capacity values must be checked and changed consistently within the assignment workflow.

A database transaction is the correctness boundary: an assignment should not be considered successful unless all required assignment and capacity changes commit.

## 11. Transactional Outbox

The transactional outbox addresses the gap between a database transaction and a separate queue operation.

An order-related business transaction can persist an outbox event in PostgreSQL. A separate publisher later moves that event into BullMQ.

### 11.1 Claiming events

The publisher:

- Processes batches of up to 25 events.
- Claims pending events.
- Reclaims processing events with missing or expired leases.
- Uses `FOR UPDATE SKIP LOCKED` to allow multiple publisher instances to claim separate rows.
- Sets a processing status and lease timestamp.
- Increments the attempt count.

The lease duration is 60 seconds.

### 11.2 Publishing events

The current supported dispatch event is:

`ORDER_READY_FOR_DISPATCH`

The publisher enqueues a BullMQ job using the outbox event ID as the stable job ID.

After successful enqueueing, the publisher marks the event as published and clears its lease.

The update checks the event's processing state and lease timestamp so an expired publisher cannot overwrite a newer claim.

### 11.3 Failure handling

Failed claims are released for a later publishing pass, subject to claim ownership checks.

Unsupported event types are treated as errors rather than silently published.

The runtime starts an initial publishing pass and then polls periodically at one-second intervals. It prevents overlapping passes within the same process.

The outbox is the durable record of pending publication. Redis Pub/Sub is not used as the durable business-event store.

## 12. Real-Time Tracking

The tracking endpoint is:

`GET /api/orders/:id/track`

Transport: Server-Sent Events.

Only an authenticated customer who owns the order should receive its tracking stream.

### 12.1 Initial snapshot and event delivery

The tracking workflow:

1. Authenticates the customer.
2. Verifies order ownership.
3. Subscribes to the relevant order event channel.
4. Prepares the initial tracking snapshot.
5. Buffers events that arrive while the snapshot is being prepared.
6. Sends the snapshot.
7. Flushes buffered events.
8. Continues streaming live events.
9. Sends periodic heartbeat messages.
10. Removes listeners and subscriptions when the client disconnects.

This ordering reduces the risk of losing an update between snapshot creation and subscription.

### 12.2 Event types

- `SNAPSHOT`
- `LOCATION_UPDATED`
- `ORDER_STATUS_UPDATED`

Redis Pub/Sub distributes order-specific tracking updates to the SSE layer.

### 12.3 Rider visibility and freshness

The tracking service returns rider information only when the delivery assignment is active.

A location is considered online only when it is within the 60-second freshness threshold and its age is non-negative.

If there is no active assignment or no sufficiently fresh location, the API does not present an actionable rider location or reliable ETA.

### 12.4 ETA calculation

ETA is calculated using:

- Haversine geographic distance.
- A road-distance adjustment factor.
- An assumed average city speed.

This is a distance-based estimate, not a live navigation or traffic prediction.

## 13. Payment Webhook Verification

The payment endpoint is:

`POST /api/payments/webhook`

### 13.1 Raw-body requirement

The application mounts the payment webhook route with `express.raw()` before the general `express.json()` middleware.

This preserves the original request bytes needed for HMAC verification.

### 13.2 Signature contract

Required header:

```text
X-Signature: t=<unix-seconds>,v1=<hex-signature>
```

The signed message is:

```text
<timestamp>.<raw-request-body>
```

The signature algorithm is HMAC-SHA256 using the configured webhook secret.

### 13.3 Verification and processing

The payment middleware and service enforce the webhook contract, including:

- Signature verification.
- Timestamp freshness.
- Replay protection.
- Event ID deduplication.
- Order and payment amount validation.
- Valid payment-state updates.

The `PaymentEvent.providerEventId` unique constraint prevents the same provider event from being applied as a new event more than once.

Payment state and associated event processing must remain transactionally consistent.

The secret is provided through environment configuration and must never be committed.

## 14. Deterministic Customer Support

The support endpoint is:

`POST /api/support/ask`

The current support implementation is deterministic and backend-tool-grounded. It does not invoke an external LLM provider.

### 14.1 Context retrieval

The support tools retrieve:

- The customer's order.
- Payment information.
- Restaurant information.
- Tracking snapshot and rider status.

Order ownership is checked before question processing. A customer cannot use the support endpoint to retrieve another customer's order context.

### 14.2 Question classification

The service classifies questions into:

| Category | Example subject |
|---|---|
| `ORDER_STATUS` | Order progress or current status |
| `PAYMENT` | Payment, charge or refund status |
| `DELIVERY` | Rider, location, delay or ETA |
| `RESTAURANT` | Restaurant or preparation information |
| `GENERAL` | Unsupported or unrelated question |

### 14.3 Response construction

Responses use actual database and tracking values.

Examples of supported information include:

- Current order status.
- Current payment status.
- Restaurant name.
- Whether an active rider assignment exists.
- Whether the rider location is fresh.
- ETA when a fresh location and estimate are available.

If data is missing or stale, the support service explicitly reports that the information or reliable ETA is unavailable.

### 14.4 Prompt-injection handling

The service recognizes common attempts to override instructions or bypass authorization.

Importantly, order ownership is verified before prompt-injection handling. The support endpoint does not disclose order context to an unauthorized customer.

### 14.5 Scope

This implementation prioritizes grounded, predictable responses over open-ended language generation.

An external LLM integration would be a separate future enhancement and is not claimed as part of the current implementation.

## 15. Evaluation Integration

The evaluation module exposes:

`POST /api/eval/actors`

It provisions evaluator actors for:

- Riders.
- Restaurants.
- Customers.

The request includes actor counts, a geographic reference point and rider capacity. The response includes actor identifiers and tokens needed by the evaluator.

The endpoint is controlled by an environment flag and must be enabled in the evaluation environment as required.

The evaluator-facing API paths and response fields must remain unchanged.

## 16. Startup and Graceful Shutdown

The application runtime is managed by `src/server.ts`.

### 16.1 Startup

1. Load environment configuration.
2. Start the Express HTTP server.
3. Start the dispatch worker.
4. Run an initial outbox publishing pass.
5. Start periodic outbox polling.

### 16.2 Graceful shutdown

On `SIGINT` or `SIGTERM`, the server:

1. Prevents duplicate shutdown execution.
2. Stops the outbox polling timer.
3. Stops accepting new HTTP connections.
4. Closes active SSE connections.
5. Waits for an in-flight outbox publishing pass.
6. Closes tracking event subscriptions.
7. Stops the dispatch worker.
8. Closes the BullMQ queue.
9. Closes the shared Redis connection.
10. Disconnects Prisma.
11. Exits after cleanup.

This lifecycle is important because background workers, Redis subscriptions and SSE connections are long-lived resources.

## 17. Testing Strategy

The test suite uses Vitest and Supertest.

The implementation has been tested across:

- Authentication and role authorization.
- Order creation and idempotency.
- Order state transitions.
- Rider location and freshness.
- Dispatch selection and offer lifecycle.
- Capacity and concurrent assignment behaviour.
- Tracking snapshots and event delivery.
- ETA calculation.
- Payment signature and replay handling.
- Support ownership and grounded responses.

Latest previously recorded verification:

- 14 test files passed.
- 161 tests passed.
- TypeScript build passed.

These results should be refreshed after the final source changes and before submission.

## 18. Workload and Performance Targets

The challenge describes:

- Approximately 50,000 orders per day in one city.
- A dispatch simulation of 200 orders and 100 moving riders.
- A concurrency scenario of 100 riders and 300 orders within two minutes.
- Zero double assignments.

The architecture addresses these scenarios through asynchronous dispatch, database constraints, transactions, indexed lookups and idempotent processing.

A workload specification is not proof of production throughput. Deployment load testing and operational monitoring are still necessary to establish actual capacity.

## 19. Engineering Trade-offs and Limitations

### PostgreSQL as source of truth

Critical business state remains in PostgreSQL. Redis is used for queue infrastructure and event distribution rather than replacing transactional storage.

### Outbox plus queue

The outbox reduces the risk of losing dispatch work between a database commit and queue publication. Queue processing remains retryable.

### Pub/Sub for tracking

Redis Pub/Sub is suitable for live event distribution but does not provide durable message history. The tracking snapshot and persisted database state provide the current state when a client connects.

### Distance-based ETA

The ETA is an estimate derived from geographic distance and configured assumptions. It is not equivalent to live road routing.

### Deterministic support

The support module intentionally returns only information grounded in backend data. Its supported question categories are limited, but this avoids unsupported claims about orders or delivery status.

### Location history

Frequent location updates can grow the rider-location table quickly. A larger production deployment should introduce retention, archival or partitioning policies.

## 20. Future Improvements

Potential extensions beyond the current challenge scope:

- Live road-routing and traffic-aware ETA.
- Location-history partitioning and retention.
- Queue-depth and dispatch-latency metrics.
- Distributed tracing and structured operational dashboards.
- More advanced dispatch optimisation.
- Durable tracking event replay.
- Rate limiting and abuse protection.
- Optional LLM-backed support with strict tool authorization and verified context.
- Automated deployment health checks and load testing.

These are future improvements, not claims about current functionality.

---

**Tomato Live**

AccioJob India AI Open Round 2

Software Engineer (Backend) — Build
