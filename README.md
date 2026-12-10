# Loan Account & Ledger Service

A production-grade double-entry loan account, schedule, repayment, and overdue accrual service built with **Node.js 20**, **Express**, and **PostgreSQL 16** (`pg`, no ORM).

## Overview

This service manages the full lifecycle of microfinance-style loans: borrower onboarding, loan product creation, amortization schedule generation (flat and reducing-balance), disbursement, idempotent repayment posting with double-entry ledgering, daily penalty/overdue-interest accrual, immutable audit logging, and per-loan reconciliation. All monetary values are stored as `BIGINT` whole paise with JavaScript `BigInt` arithmetic to guarantee exactness down to the last paisa.

## Key Features

| Feature | Description |
|---------|-------------|
| **Double-entry ledger** | Every financial event writes balanced `transactions` + `ledger_entries` across `CASH`, `LOAN_RECEIVABLE`, `INTEREST_INCOME`, `PENALTY_INCOME` |
| **Exact money handling** | `BIGINT` paise in Postgres, `BigInt` in Node.js, strict two-decimal rupee parsing, fixed-point EMI math |
| **Append-only immutability** | Database triggers block `UPDATE`/`DELETE`/`TRUNCATE` on `ledger_entries`, `repayment_allocations`, `audit_log` |
| **Commit-time balance check** | `DEFERRABLE INITIALLY DEFERRED` constraint verifies `SUM(debits) = SUM(credits)` per transaction |
| **Idempotent repayments** | SHA-256 request hash + `Idempotency-Key` header; replays saved response on duplicate key, `409` on conflicting payload |
| **Concurrency safety** | `SELECT ... FOR UPDATE` on the loan row serializes concurrent repayments and accruals |
| **Out-of-order repayments** | Historical `paid_at` accepted with `value_date`, flagged `out_of_order: true` |
| **Daily accrual job** | Penalty and overdue interest accrual, idempotent per instalment/date via `UNIQUE` constraint |
| **Per-loan reconciliation** | `LOAN_RECEIVABLE = disbursed_principal + accrued_charges − allocations`, verified on replay |
| **Role-based access control** | `loan_officer`, `manager`, `auditor` with JWT authentication |
| **Immutable audit trail** | `audit_log` with before/after JSONB snapshots for every mutating action |
| **OpenAPI 3.0 spec** | `openapi.yaml` served at `GET /openapi.yaml` |
| **Postman collection** | `postman_collection.json` with 13 end-to-end requests |

## Project Structure

```
loan-account-ledger-service/
├── src/
│   ├── server.js          # Entry point: Express app + accrual cron + graceful shutdown
│   ├── app.js             # Express app, route mounting, /health, /openapi.yaml, error handler
│   ├── db.js              # pg Pool, BigInt/DATE type parsers, withTransaction(), toJsonSafe()
│   ├── money.js           # Rupee↔paise parsing, BigInt half-up division, ValidationError
│   ├── schedule.js        # EMI schedule builder (flat & reducing balance, fixed-point math)
│   ├── allocation.js      # Load obligations + compute payment allocation (oldest-due first)
│   ├── accrual.js         # Daily penalty/overdue-interest accrual job + cron scheduler
│   ├── ledger.js          # Double-entry transaction posting, trial balance, derived balances
│   ├── repayments.js      # Repayment posting: idempotency, locking, validation, allocation
│   ├── loans.js           # Borrowers, products, loans, disbursement, loan+schedule fetch
│   ├── audit.js           # Immutable audit log writes/reads
│   ├── errors.js          # HTTP error classes (400/401/403/404/409/422)
│   ├── middleware/auth.js # JWT auth (bcrypt + jsonwebtoken), role-based access control
│   └── routes/            # auth, borrowers, products, loans, audit
├── scripts/
│   ├── migrate.js         # Runs db/schema.sql against the configured DB
│   ├── seed.js            # Synthetic data generator (3 users, 3 products, 220 borrowers, 300 loans, 5,000 events)
│   └── replay.js          # Replays 5,000 events, verifies trial balance + per-loan reconciliation
├── db/
│   └── schema.sql         # Full schema + append-only triggers + deferred balance constraint
├── tests/                 # 6 Jest + Supertest suites (26 tests)
├── docker-compose.yml     # postgres:16 + api service
├── api.Dockerfile
├── docker/init/01-create-test-db.sql
├── openapi.yaml           # OpenAPI 3.0 spec
├── postman_collection.json # 13-request end-to-end Postman collection
├── TESTING.md             # Postman testing guide for reviewers
├── render.yaml            # Render Blueprint (PostgreSQL 16 + Docker web service)
├── WRITEUP.md             # Technical write-up
├── .env.example
└── package.json
```

## Quick Start (Docker Compose)

```bash
# 1. Copy environment configuration
cp .env.example .env

# 2. Start PostgreSQL 16 + API (fresh database volume)
docker compose down -v && docker compose up --build -d

# 3. Wait for health check
curl -s http://localhost:3000/health
# Expected: {"status":"ok"}

# 4. Seed synthetic data and run the 5,000-event replay
docker compose exec api npm run db:seed
docker compose exec api npm run replay
```

## Local Development & Tests

```bash
# 1. Copy environment configuration
cp .env.example .env

# 2. Ensure PostgreSQL is running
docker compose up -d db

# 3. Install dependencies
npm install

# 4. Migrate both databases
npm run db:migrate
NODE_ENV=test npm run db:migrate

# 5. Run all automated Jest & Supertest suites
npm test

# 6. Run the API server locally
npm start
```

## Seeded Demo Credentials

| Username | Role | Password |
|----------|------|----------|
| `officer1` | `loan_officer` | `demo-pass-123` (or `SEED_DEFAULT_PASSWORD`) |
| `manager1` | `manager` | `demo-pass-123` |
| `auditor1` | `auditor` | `demo-pass-123` |

## API Endpoints

| Method | Path | Roles | Description |
|--------|------|-------|-------------|
| `GET` | `/health` | All | Health check |
| `GET` | `/openapi.yaml` | All | OpenAPI 3.0 specification |
| `POST` | `/auth/login` | All | Authenticate, returns JWT |
| `POST` | `/borrowers` | officer, manager | Create a borrower |
| `GET` | `/borrowers/:id` | officer, manager, auditor | Get a borrower |
| `GET` | `/products` | officer, manager, auditor | List loan products |
| `POST` | `/products` | manager | Create a loan product |
| `POST` | `/loans` | officer, manager | Create a loan (generates schedule) |
| `GET` | `/loans/:id` | officer, manager, auditor | Get loan with schedule & outstanding balance |
| `POST` | `/loans/:id/disburse` | manager | Disburse a loan |
| `GET` | `/loans/:id/schedule` | officer, manager, auditor | View amortization schedule |
| `POST` | `/loans/:id/repayments` | officer, manager | Post a repayment (Idempotency-Key header) |
| `GET` | `/loans/:id/ledger` | officer, manager, auditor | View double-entry ledger for a loan |
| `GET` | `/audit-logs` | manager, auditor | View immutable audit trail |
| `GET` | `/ledger/trial-balance` | officer, manager, auditor | Global double-entry trial balance |
| `POST` | `/jobs/accrual` | manager | Trigger daily accrual job |

## Verification Results

The service has been verified end-to-end:

| Check | Result |
|-------|--------|
| Fresh Docker boot + health check | ✅ `{"status":"ok"}` |
| OpenAPI 3.0 spec served | ✅ Served at `/openapi.yaml` |
| Both databases exist (`loan_ledger`, `loan_ledger_test`) | ✅ |
| Schema test suite | ✅ 6/6 passed |
| Schedule math test suite | ✅ 6/6 passed |
| Auth & audit test suite | ✅ 3/3 passed |
| Loans & repayments test suite | ✅ 4/4 passed |
| Idempotency & concurrency test suite | ✅ 5/5 passed |
| Accrual & replay test suite | ✅ 2/2 passed |
| **Full Jest + Supertest suite** | ✅ **26/26 passed** |
| Seed: 220 borrowers, 3 products, 300 loans, 5,000 events | ✅ |
| 5,000-event replay | ✅ Ledger balanced, 300/300 loans reconciled |
| Global trial balance | ✅ Debits = Credits |
| Append-only triggers (UPDATE/DELETE/TRUNCATE blocked) | ✅ |
| Commit-time double-entry balance check | ✅ |
| Idempotent replay (duplicate key → `Idempotent-Replay: true`) | ✅ |
| Concurrency safety (`FOR UPDATE` prevents over-allocation) | ✅ |

## Postman Testing

A 13-request Postman collection (`postman_collection.json`) is included for manual end-to-end testing. See `TESTING.md` for the step-by-step reviewer guide.

## Cloud Deployment (Render)

`render.yaml` is a Render Blueprint that provisions:
- `loan-ledger-db` — PostgreSQL 16 managed database
- `loan-ledger-api` — Docker web service (auto-runs `node scripts/migrate.js && node src/server.js`)

Deploy via Render Dashboard → **New + → Blueprint** → connect your GitHub repository.

## License

Private — internal use only.