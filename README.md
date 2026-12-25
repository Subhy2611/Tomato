

# Tomato Live

### Order Dispatch and Real-Time Delivery Tracking Backend

**Challenge:** AccioJob India AI Open Round 2

**Track:** Software Engineer (Backend) — Build

**Repository:** https://github.com/Subhy2611/Tomato

---

## 1. Project Overview

Tomato Live is a backend system for managing food orders, asynchronous rider dispatch, delivery assignments, payment verification and real-time order tracking.

The challenge targets a single-city delivery environment handling approximately **50,000 orders per day**. The system is designed to maintain reliable order processing and assignment correctness under concurrent workloads.

The implementation combines:

- Transactional order management and idempotency.
- JWT authentication and role-based access control.
- Rider location updates and geospatial discovery.
- Queue-driven dispatch using Redis and BullMQ.
- Time-bound rider offers and capacity enforcement.
- Real-time tracking through Server-Sent Events (SSE).
- Payment webhook verification and replay protection.
- Deterministic, order-grounded customer support.
- Automated unit and integration testing.

The primary engineering focus is correctness under retries, asynchronous processing and concurrent operations.

## 2. Challenge Objectives

The backend addresses the following requirements:

1. Authenticate customers, restaurants and riders.
2. Create and retrieve orders while preserving the required API contract.
3. Enforce valid order lifecycle transitions.
4. Prevent duplicate order creation through idempotency.
5. Store rider location updates and detect stale riders.
6. Find nearby eligible riders for delivery dispatch.
7. Process dispatch asynchronously rather than blocking order requests.
8. Enforce rider capacity and prevent double assignments.
9. Manage time-bound offers and sequential retries.
10. Provide authenticated live tracking and ETA information.
11. Verify payment webhooks securely and idempotently.
12. Provide customer support based on actual order and tracking data.

## 3. Technology Stack

| Area | Technology |
|---|---|
| Runtime | Node.js 22+ |
| Language | TypeScript |
| Backend framework | Express.js |
| Database | PostgreSQL |
| Geospatial support | PostGIS |
| ORM | Prisma |
| Queue processing | BullMQ |
| Cache and messaging | Redis |
| Authentication | JWT |
| Request validation | Zod |
| Password hashing | bcryptjs |
| Logging | Pino |
| Real-time transport | Server-Sent Events |
| Testing | Vitest and Supertest |
| Infrastructure | Docker Compose |

## 4. Architecture at a Glance

The application uses a modular backend architecture.

- **Express API:** Handles HTTP requests, middleware, authentication and routing.
- **Business modules:** Separate order, rider, dispatch, payment, tracking and support logic.
- **PostgreSQL:** Primary source of truth for users, orders, payments, offers, assignments and events.
- **PostGIS:** Supports location-aware rider discovery.
- **Redis and BullMQ:** Execute dispatch jobs asynchronously.
- **Transactional outbox:** Bridges committed database events to background queue processing.
- **Redis Pub/Sub and SSE:** Distribute tracking updates to connected customers.

See [`ARCHITECTURE.md`](ARCHITECTURE.md) for the detailed component design, database model, workflows, concurrency safeguards and engineering trade-offs.

## 5. Project Structure

```text
tomato-live/
├── prisma/
│   └── schema.prisma
├── src/
│   ├── app.ts
│   ├── server.ts
│   ├── config/
│   │   └── redis.ts
│   ├── database/
│   │   ├── prisma.ts
│   │   └── check-db.ts
│   ├── modules/
│   │   ├── auth/
│   │   ├── orders/
│   │   ├── riders/
│   │   ├── dispatch/
│   │   ├── payments/
│   │   ├── tracking/
│   │   ├── support/
│   │   └── eval/
│   ├── queues/
│   │   └── dispatch.queue.ts
│   ├── workers/
│   │   ├── dispatch.worker.ts
│   │   └── outbox.publisher.ts
│   └── types/
├── tests/
│   ├── unit/
│   ├── integration/
│   └── concurrency/
├── docker/
├── docs/
│   └── diagrams/
├── compose.yaml
├── .env.example
├── README.md
└── ARCHITECTURE.md
```

The exact test and infrastructure subdirectories may evolve as the project is finalised.

## 6. Local Setup

### Prerequisites

- Node.js 22 or later.
- npm.
- Git.
- Docker Desktop with Docker Compose.

### Clone the repository

```bash
git clone https://github.com/Subhy2611/Tomato.git
cd Tomato
```

### Install dependencies

```bash
npm install
```

### Configure environment variables

Create a local environment file from the example:

```powershell
Copy-Item .env.example .env
```

Configure the values required by the application, including:

- PostgreSQL connection.
- Redis connection.
- JWT configuration.
- Payment webhook secret.
- Evaluation-mode configuration, where required.

Use `.env.example` as the source of truth for the exact variable names.

Never commit `.env`, access tokens, passwords or production credentials.

### Start PostgreSQL and Redis

```bash
docker compose up -d
```

Check container health:

```bash
docker compose ps
```

The PostgreSQL service must have the required PostGIS extension enabled.

### Generate Prisma Client and apply migrations

```bash
npx prisma generate
npx prisma migrate deploy
```

Use the repository's committed migrations when preparing a fresh database.

### Start the development server

```bash
npm run dev
```

The default application port is `3000`, unless overridden by `PORT`.

Health endpoint:

```text
GET /health
```

## 7. API Contract

Base path:

```text
/api
```

Protected endpoints use JWT Bearer authentication unless otherwise specified. Resource ownership and role restrictions are enforced by the relevant routes and services.

### Evaluator-facing endpoints

| Method | Endpoint | Purpose |
|---|---|---|
| POST | `/api/orders` | Create an order |
| POST | `/api/orders/:id/status` | Update order status |
| POST | `/api/riders/:id/location` | Submit rider location |
| POST | `/api/riders/:id/offers/:offerId/accept` | Accept a delivery offer |
| GET | `/api/orders/:id` | Retrieve order details |
| GET | `/api/orders/:id/track` | Stream live tracking updates |
| GET | `/api/riders/:id/offers` | Retrieve rider offers |
| POST | `/api/eval/actors` | Provision evaluator actors |
| POST | `/api/payments/webhook` | Process payment webhook |
| POST | `/api/support/ask` | Ask an order-related support question |

Authentication endpoints are provided under `/api/auth`.

### 7.1 Order creation

**Endpoint:** `POST /api/orders`

Required header:

```text
Idempotency-Key: <unique-client-generated-key>
```

The backend calculates the order total from the submitted item quantities and prices. The client must not be trusted to supply the final total.

The evaluator-required order response fields include:

- `id`
- `status`
- `total`

Idempotency behaviour:

- Same key and same payload: return the original result.
- Same key and different payload: reject the conflicting request.
- Concurrent retries must not create duplicate orders.

### 7.2 Order lifecycle

The order state model is:

```text
PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED
   └──────────────→ CANCELLED
```

The service validates allowed transitions and enforces payment and ownership rules.

### 7.3 Rider location

**Endpoint:** `POST /api/riders/:id/location`

Rider location updates are persisted and used by dispatch and tracking.

The challenge's expected location-ping interval is five seconds. A rider whose latest location is older than 60 seconds is treated as offline for availability and tracking decisions.

### 7.4 Rider offers

**Endpoint:** `GET /api/riders/:id/offers`

The evaluator expects an offers collection containing the offer and order identifiers:

```json
{
  "offers": [
    {
      "offer_id": "offer-id",
      "order_id": "order-id"
    }
  ]
}
```

### 7.5 Rider offer acceptance

**Endpoint:** `POST /api/riders/:id/offers/:offerId/accept`

Acceptance validates offer ownership, offer status, expiry, rider eligibility and remaining capacity.

The assignment operation must prevent an order from being assigned to multiple riders.

### 7.6 Live tracking

**Endpoint:** `GET /api/orders/:id/track`

Transport: Server-Sent Events.

The authenticated customer receives an initial tracking snapshot and subsequent order or location updates.

### 7.7 Payment webhook

**Endpoint:** `POST /api/payments/webhook`

Required signature header:

```text
X-Signature: t=<unix-seconds>,v1=<hex-signature>
```

The HMAC-SHA256 message is:

```text
<timestamp>.<raw-request-body>
```

The endpoint preserves raw request bytes before JSON parsing.

The handler validates the signature, timestamp, event identity, replay protection, order and payment amount before applying a payment result.

Configure the webhook secret through the deployment environment. Do not place secret values in source control or public documentation.

### 7.8 Customer support

**Endpoint:** `POST /api/support/ask`

The support module retrieves the customer's order and tracking context through backend service functions.

It supports questions classified as:

- `ORDER_STATUS`
- `PAYMENT`
- `DELIVERY`
- `RESTAURANT`
- `GENERAL`

Responses are built from verified application data. If tracking or payment information is unavailable, the service communicates that limitation rather than inventing an answer.

The current implementation is deterministic and does not depend on an external LLM provider.

## 8. Evaluation Integration

### Evaluator actor provisioning

**Endpoint:** `POST /api/eval/actors`

The evaluator integration accepts a request in this general structure:

```json
{
  "riders": 10,
  "restaurants": 5,
  "customers": 10,
  "near": {
    "lat": 18.5204,
    "lng": 73.8567
  },
  "rider_capacity": 2
}
```

The response provides actor IDs and authentication tokens for riders, restaurants and customers, together with rider capacity.

This endpoint is controlled by the application's evaluation configuration and must be enabled appropriately in the evaluation environment.

### Payment evaluation

The payment integration follows the required webhook body and signature contract. The evaluation deployment must use the configured test secret supplied by the challenge environment.

Do not commit evaluator credentials or secrets to GitHub.

## 9. Milestone Implementation

### M1 — Authentication, Authorization and Validation

- JWT-based authentication.
- Role-based authorization.
- Password hashing.
- Request validation.
- Standardized API errors.
- Protected resource access.

### M2 — Order State Machine and Idempotency

- Order creation and retrieval.
- Controlled order lifecycle.
- Backend total calculation.
- Transactional order creation.
- Idempotency-key and request-hash validation.
- Duplicate request protection.

### M3 — Rider Location and Availability

- Rider location updates.
- Geospatial location support.
- Location history.
- Five-second ping workload support.
- Sixty-second stale-location threshold.
- Rider availability checks.

### M4 — Asynchronous Dispatch and Concurrency Safety

- BullMQ-based dispatch queue.
- Nearby eligible rider discovery.
- Time-bound offers with a 30-second expiry.
- Sequential retries after rejection or expiry.
- Rider capacity enforcement.
- Transactional assignment safeguards.
- Protection against double assignment.

### M5 — Real-Time Tracking and ETA

- Authenticated customer tracking.
- Initial SSE snapshot.
- Buffered event delivery around snapshot creation.
- Location and order-status events.
- Redis Pub/Sub distribution.
- Heartbeats and connection cleanup.
- ETA estimation from rider location and delivery coordinates.

### M6 — Payment Verification

- Raw-body HMAC-SHA256 verification.
- Timestamp freshness validation.
- Replay protection.
- Duplicate provider-event protection.
- Order and amount verification.
- Safe payment state transitions.

### M7 — Grounded Customer Support

- Order-aware backend context retrieval.
- Customer ownership verification.
- Question classification.
- Grounded order, payment, restaurant and delivery responses.
- Handling of missing or stale tracking information.
- Recognition and rejection of common prompt-injection attempts.

The current M7 implementation is deterministic. It uses application data through backend tools and does not claim to be a hosted or generative LLM integration.

## 10. Reliability and Performance

The challenge specifies a single-city workload of approximately 50,000 orders per day.

The documented evaluation scenarios include:

**Dispatch simulation**

- 200 orders.
- 100 moving riders.

**Concurrency evaluation**

- 100 riders.
- 300 orders.
- Two-minute evaluation window.
- Zero double assignments.

Critical correctness invariants:

- An order cannot have multiple delivery assignments.
- A rider cannot exceed configured capacity.
- An expired offer cannot be accepted.
- Concurrent requests cannot bypass assignment checks.
- Duplicate order requests cannot create duplicate orders.
- Duplicate payment events cannot be applied repeatedly.

The implementation uses database transactions, unique constraints, idempotency, queue processing and outbox-based publication to protect these workflows.

These are design and evaluation targets; production-scale throughput should be established through deployment load testing rather than inferred from the daily workload target.

## 11. Build and Test

Build the TypeScript project:

```bash
npm run build
```

Run the full test suite:

```bash
npm test
```

Run only unit tests:

```bash
npm run test:unit
```

Run only integration tests:

```bash
npm run test:integration
```

The latest recorded verification before final documentation was:

- TypeScript build: passed.
- Test files: 14 passed.
- Tests: 161 passed.

Re-run the build and complete suite after the final documentation and code changes. Documentation changes alone should not affect the build, but the final submission should use a fresh verification result.

## 12. API Documentation and Deployment

The challenge requires API documentation to be available at:

```text
/docs
```

**Release check:** Verify that the running application serves the OpenAPI/Swagger documentation at this path before declaring this requirement complete.

The deployment must provide:

- Publicly reachable API.
- PostgreSQL with PostGIS support.
- Redis connectivity.
- Correct production environment variables.
- Evaluation actor provisioning when required.
- Payment webhook configuration.
- API documentation.
- Persistent service availability.

The challenge deployment must remain available through **31 January 2027**.

### Test accounts

Add only credentials that have been created and verified in the live deployment.

| Role | Verified access details |
|---|---|
| Customer | To be added after deployment verification |
| Restaurant | To be added after deployment verification |
| Rider | To be added after deployment verification |

Never publish production passwords, private tokens or secret keys.

## 13. AI Usage Disclosure

AI assistance was used during development for engineering guidance, implementation support, debugging, edge-case analysis, test design and documentation.

The application's core business operations remain implemented in the backend through TypeScript services, database transactions, queue workers and validation logic.

The customer-support module retrieves actual order and tracking information through backend tools and constructs deterministic responses from that context. It does not currently invoke an external generative AI model.

## 14. Known Scope and Limitations

- ETA is an estimate based on geographic distance and configured assumptions, not a live traffic-routing prediction.
- Redis Pub/Sub is used for live event distribution; durable business events are persisted separately through the outbox.
- The support module is deterministic and limited to its supported question categories.
- Submitted item prices are checkout inputs for this challenge; without an authoritative menu/pricing catalogue, they do not establish production-grade price integrity.
- Public deployment, live credentials, `/docs` availability and evaluator acceptance must be verified separately.

---

**Tomato Live**

AccioJob India AI Open Round 2

Software Engineer (Backend) — Build

Repository: https://github.com/Subhy2611/Tomato
