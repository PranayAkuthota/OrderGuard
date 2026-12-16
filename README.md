# OrderGuard

**Order Lifecycle & Inventory Consistency Engine**

OrderGuard is a Node.js/Express + MongoDB/Mongoose backend and React (Vite + Tailwind CSS) frontend for managing product inventory, customer orders, and fulfillment status transitions with atomic stock reservation checks.

---

## Core Capabilities

- **Order State Machine (`services/ruleEngine.js`)**
  - Forward fulfillment path: `PENDING -> CONFIRMED -> PACKED -> SHIPPED -> DELIVERED`
  - Cancellation path: `PENDING`, `CONFIRMED`, or `PACKED` -> `CANCELLED` (`SHIPPED`, `DELIVERED`, and `CANCELLED` are terminal with respect to cancellation/further forward transitions)
- **Inventory Reservation & Rollback (`controllers/orderController.js`)**
  - Validates positive integer quantities and aggregates duplicate `productId` line items before reserving stock (`stock >= quantity`, incrementing `reservedStock` and decrementing `stock`).
  - Uses a MongoDB multi-document transaction (`mongoose.startSession()`) when connected to a replica set, and falls back to per-product atomic conditional updates with compensatory rollback on standalone MongoDB instances.
  - Guards order status transitions with an atomic conditional update (`{ _id, status: currentStatus }`), ensures `reservedStock` cannot go negative (`reservedStock >= quantity`), and keeps `Product.status` (`ACTIVE` ↔ `OUT_OF_STOCK`) synchronized when stock hits `0` or is restored (leaving `DRAFT` untouched).
  - Supports an optional `Idempotency-Key` header on `POST /order`, backed by a partial unique index on `{ userId, idempotencyKey }` and a SHA-256 payload fingerprint (`200 OK` replay on identical retry without re-deducting inventory; `409 Conflict` if reused with a different payload).
- **JWT Authentication & Role-Based Access Control (`middleware/authMiddleware.js`)**
  - Supports `CUSTOMER` and `SELLER` roles via `auth` and `requireRole(...roles)`.
  - Public registration (`POST /auth/register`) creates `CUSTOMER` accounts only; `SELLER` accounts must be provisioned directly in the database or via seeding.
- **Merchant Dashboard & Storefront (`frontend/`)**
  - React + Vite + Tailwind CSS UI with seller management views (dashboard, orders, products, inventory, customers, analytics) and customer storefront/checkout/order tracking.

---

## API Endpoints

### Health
- `GET /` — Basic API banner
- `GET /health` & `GET /api/health` — Readiness check reporting service and MongoDB connection state (`200 ok` when connected, `503 degraded` otherwise)

### Authentication (`/auth`)
- `POST /auth/register` — Register a new `CUSTOMER` account
- `POST /auth/login` — Authenticate and receive a JWT

### Inventory (`/inventory`)
- `GET /inventory` — List products with search, category/status filters, sorting, and bounded pagination (`page >= 1`, `1 <= limit <= 100`)
- `GET /inventory/:id` — Get a single product by ID
- `POST /inventory/add` — Create a product (**Auth + `SELLER`**)
- `POST /inventory/reduce` — Atomically decrement product stock (**Auth + `SELLER`**)
- `PUT /inventory/:id` — Update allowlisted product fields (**Auth + `SELLER`**)
- `DELETE /inventory/:id` — Delete a product (**Auth + `SELLER`**)

### Orders (`/order`)
- `POST /order` — Create an order and reserve item stock (**Auth**; optional `Idempotency-Key` header up to 128 non-whitespace chars for safe retries: returns `201` on creation, `200` on matching retry, `409` on payload mismatch)
- `GET /order` — List orders (`CUSTOMER` sees own orders; `SELLER` sees all) (**Auth**)
- `GET /order/:id` — Get order details (scoped to owner for `CUSTOMER`) (**Auth**)
- `POST /order/status` — Transition order status and update inventory/reserves (**Auth + `SELLER`**)

### Customers (`/customers`)
- `GET /customers` — Aggregated customer order metrics with search and bounded pagination (**Auth + `SELLER`**)

---

## Environment Variables

Copy `.env.example` to `.env` at the repository root and configure:

```env
PORT=5001
MONGO_URI=mongodb://127.0.0.1:27017/orderguard
JWT_SECRET=replace-with-a-long-random-secret
```

- `JWT_SECRET` is required outside `NODE_ENV=test` (there is no hardcoded fallback secret in production/development).
- `VITE_API_URL` (optional in `frontend/.env`): overrides the frontend API base URL (defaults to `http://localhost:5001`).

---

## Local Setup

### 1. Backend
```bash
npm install
cp .env.example .env
# Ensure MongoDB is running locally or update MONGO_URI in .env
npm run dev
```

On startup, `config/mongo.js` seeds 8 starter products automatically if the `products` collection is empty.

### 2. Frontend
```bash
cd frontend
npm install
npm run dev
```

Vite serves the frontend locally (by default on `http://localhost:5173`).

---

## Running Tests

Run the fast unit/controller test suite (mocked Mongoose models/sessions, no running `mongod` required):

```bash
npm test
```

The unit/controller suite (`tests/*.test.js`) covers:
- Order state transition rules (`services/ruleEngine.js`)
- JWT configuration, `auth` / `requireRole` middleware, route protection, and `CUSTOMER`-locked registration
- Order item validation, `Idempotency-Key` replay/conflict & `E11000` recovery, duplicate `productId` aggregation, stock exhaustion, standalone rollback behavior, and concurrent `updateOrderStatus` protection
- Health/readiness endpoints (`/health`, `/api/health`) and centralized Express error handling (`middleware/errorMiddleware.js`)
- Inventory update field allowlisting, `ACTIVE`/`OUT_OF_STOCK` status synchronization, pagination bounds clamping, regex search escaping, `Order` schema indexes, and seller seed helpers

### Live MongoDB Integration Verification

To verify real MongoDB behavior (replica-set transaction vs. standalone fallback, `Order` index sync, and concurrent order/cancellation contention) against a running `mongod`:

```bash
# Optionally point to a dedicated database/replica set:
# TEST_MONGO_URI=mongodb://127.0.0.1:27017/orderguard_integration_test npm run test:integration
npm run test:integration
```

---

## Seller Provisioning (Local / Dev)

Because `POST /auth/register` locks public sign-ups to `CUSTOMER`, create or promote a `SELLER` user with [scripts/seedSeller.js](scripts/seedSeller.js):

```bash
# Create a new SELLER account
npm run seed:seller -- --email=seller@example.com --password=your-strong-password --name="Store Admin"

# Or promote an existing user to SELLER
npm run seed:seller -- --email=existing@example.com --promote
```

---

## Standalone vs. Replica-Set MongoDB & Known Limitations

- **Transactions vs. Compensation Fallback:** Multi-document ACID transactions require a MongoDB replica set (e.g., MongoDB Atlas or a local replica set). On standalone MongoDB, `POST /order` falls back to atomic per-item updates and executes a compensatory rollback if a subsequent item fails. If the Node process crashes mid-compensation or a rollback update fails, manual reconciliation may be required (rollback failures are surfaced explicitly as `500` errors).
- **Seller Provisioning:** Public `/auth/register` always assigns the `CUSTOMER` role. Use `npm run seed:seller` (or update the user in MongoDB) to provision `SELLER` accounts.
- **Test Scope:** `npm test` mocks Mongoose model and session calls so unit/controller tests run deterministically without requiring a live MongoDB instance. Use `npm run test:integration` against a running `mongod` to verify live transaction/fallback behavior, index creation, and concurrent writes.
