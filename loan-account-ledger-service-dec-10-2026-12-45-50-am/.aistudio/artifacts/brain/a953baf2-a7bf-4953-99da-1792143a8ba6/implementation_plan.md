# Loan Account & Ledger Service

A production-grade REST service for loan origination, flat and reducing-balance EMI scheduling, append-only double-entry ledger accounting, idempotent concurrent repayment posting, scheduled overdue accrual, and deterministic 5,000-event replay verification.

## User Review & Critical Decisions

> [!IMPORTANT]
> Confirmed execution preferences from clarification:
> - **Confirmed Decision 1 (Workspace Delivery)**: All project files will be written directly into the active workspace so the complete repository can be exported as a single zip archive and verified locally with Docker and Node 20.
> - **Confirmed Decision 2 (Containerized Runtime)**: Docker Compose will provision both PostgreSQL 16 (with a dedicated test database) and the containerized Node.js API service via a multi-stage Dockerfile for single-command startup.
> - **Confirmed Decision 3 (Dual Submission Readiness)**: The repository will support both offline local reviewer setup (Docker Compose, Postman collection, OpenAPI specification, and technical write-up) and cloud deployment via a Render blueprint configuration.
> - **Accounting Amendments (A1–A8)**: Overdue accruals debit receivable and credit income at accrual time; subsequent repayments credit receivable for accrued penalty, overdue interest, and principal while crediting interest income only for scheduled interest, preserving exact per-loan reconciliation.

## 1. Overview & Core Concept

- **What It Does**: Manages the full lifecycle of microfinance and retail loans—borrower onboarding, loan product configuration, schedule generation, manager-approved disbursement, oldest-due-first repayment allocation, automated overdue penalty/interest accrual, and immutable audit logging.
- **Target Users**:
  - *Loan Officers*: Create borrowers and loan applications, view schedules, and post repayments.
  - *Managers*: Configure loan products, disburse approved loans, trigger accrual runs, and review audit logs.
  - *Auditors*: Read-only inspection of borrowers, loans, schedules, ledgers, trial balances, and immutable audit trails.
- **Key Value**: Guarantees penny-exact integer accounting, zero lost updates under concurrent repayment traffic, deterministic idempotent retries, and verifiable double-entry balance enforced both in application logic and at database commit time.

## 2. API Experience & Reviewer Workflow

- **Key End-to-End Flows**:
  1. **Bootstrap & Auth**: Reviewers start PostgreSQL and the API with a single Compose command, run schema migrations and deterministic seeding, and authenticate via JWT using seeded officer, manager, and auditor credentials.
  2. **Origination & Disbursement**: An officer creates a borrower and a loan (flat-rate or reducing-balance EMI), receives the exact paise schedule, and a manager disburses the loan (`Dr LOAN_RECEIVABLE / Cr CASH`).
  3. **Idempotent Concurrent Repayment**: Clients post repayments with an `Idempotency-Key` header; repeated identical payloads return the cached response with an `Idempotent-Replay: true` header, mismatched payloads return `409 Conflict`, and parallel requests serialize cleanly on the loan row lock.
  4. **Overdue Accrual & Replay Verification**: A scheduled daily job (also callable on demand) accrues daily penalty and overdue interest idempotently per instalment and date, while the 5,000-event replay harness validates duplicates, out-of-order arrivals, rejections, and full trial-balance reconciliation.
- **Interactive API Exploration & Tooling**:
  - OpenAPI 3.0 specification and Postman v2.1 collection with pre-configured environment variables and auth tokens.
  - Zero-frontend REST design returning canonical JSON where all monetary values are serialized as integer paise strings.

## 3. Key Product Decisions & Trade-Offs

- **Monetary Representation & Rounding**:
  - *Chosen Approach*: Store all currency amounts as `BIGINT` paise in PostgreSQL and `BigInt` in Node.js, parsing strict rupee strings (`"12000.50"`) and serializing responses via a recursive `BigInt`-to-string converter; reducing-balance EMI uses `10^18` fixed-point `BigInt` exponentiation and half-up rounding, with the final instalment absorbing any remainder.
  - *Why*: Eliminates floating-point drift and ensures principal sums equal the exact disbursed principal down to the last paisa.
  - *Alternatives Considered*: `NUMERIC` decimals with JavaScript `Number` floats, rejected due to binary rounding errors.
- **Double-Entry Ledger & Immutability**:
  - *Chosen Approach*: Derive all account and loan balances dynamically from append-only `ledger_entries`; enforce `SUM(debits) = SUM(credits)` in application code and via a `DEFERRABLE INITIALLY DEFERRED` PostgreSQL constraint trigger at `COMMIT`, alongside `BEFORE UPDATE/DELETE/TRUNCATE` triggers blocking mutations on `ledger_entries`, `repayment_allocations`, and `audit_log`.
  - *Why*: Guarantees ledger integrity even if accessed directly via SQL or if application code has a bug.
  - *Alternatives Considered*: Stored mutable balance columns updated in place, rejected due to auditability and race-condition risks.
- **Concurrency & Idempotency**:
  - *Chosen Approach*: Every repayment runs inside a single checked-out client transaction that acquires `SELECT ... FOR UPDATE` on the loan row first, checks and inserts `idempotency_keys` atomically with ledger entries and allocations, and stores a SHA-256 request hash alongside the serialized response.
  - *Why*: Prevents concurrent over-allocation and ensures timeout retries never double-post.
  - *Alternatives Considered*: Optimistic locking with retries or pool-level queries, rejected because pool queries cannot preserve transaction state and optimistic retries complicate client semantics.
- **Container & Cloud Portability**:
  - *Chosen Approach*: Include a clean `Dockerfile`, Compose service wiring for both database and API (with separate dev and test databases), `.env.example`, and a `render.yaml` blueprint.
  - *Why*: Allows immediate local verification on any laptop and one-click cloud hosting for remote reviewers.

## 4. Technical Architecture & Data Strategy *(Technical Reference)*

- **System Architecture Diagram**:

```text
┌───────────────────────────────────────────────────────────────────────────┐
│                        Clients / Tests / Postman / Replay                 │
└───────────────────────────────────┬───────────────────────────────────────┘
                                    │ HTTP (JWT Bearer + Idempotency-Key)
                                    ▼
┌───────────────────────────────────────────────────────────────────────────┐
│                         Express REST API & Middleware                     │
│   ┌──────────────┐   ┌───────────────────────┐   ┌────────────────────┐   │
│   │  Auth & RBAC │──▶│  Domain Route Routers │──▶│  JSON Safe Error & │   │
│   │  (JWT/Role)  │   │  Borrowers/Loans/Jobs │   │  Response Layer    │   │
│   └──────────────┘   └───────────┬───────────┘   └────────────────────┘   │
└──────────────────────────────────┼────────────────────────────────────────┘
                                   │ Single-Client Transaction (BEGIN/COMMIT)
                                   ▼
┌───────────────────────────────────────────────────────────────────────────┐
│                            Core Domain Services                           │
│  ┌────────────┐  ┌───────────────┐  ┌──────────────┐  ┌────────────────┐  │
│  │  Schedule  │  │  Repayments   │  │   Accrual    │  │   Ledger &     │  │
│  │  & Money   │─▶│  (Lock+Idem+  │◀─│  (Daily Cron │─▶│   Audit Log    │  │
│  │  (BigInt)  │  │  Allocation)  │  │  + On-Demand)│  │   Services     │  │
│  └────────────┘  └───────┬───────┘  └──────┬───────┘  └───────┬────────┘  │
└──────────────────────────┼─────────────────┼──────────────────┼───────────┘
                           │                 │                  │
                           ▼                 ▼                  ▼
┌───────────────────────────────────────────────────────────────────────────┐
│                          PostgreSQL 16 (Raw pg Pool)                      │
│  • DATE kept as 'YYYY-MM-DD', INT8 parsed as JS BigInt                    │
│  • Row lock (FOR UPDATE) -> Idempotency Key -> Allocations -> Ledger      │
│  • Deferred balanced-entry constraint trigger + append-only triggers      │
└───────────────────────────────────────────────────────────────────────────┘
```

- **Data Model & Accounting Flow**:
  - Core entities: users (RBAC roles), borrowers (optional `group_id` for weekly group lending), loan products (flat vs reducing, weekly 52/yr vs monthly 12/yr, annual rate and daily penalty in bps), loans, schedule items, accounts (`CASH`, `LOAN_RECEIVABLE`, `INTEREST_INCOME`, `PENALTY_INCOME`), transactions (with `value_date` and `paid_at`), append-only ledger entries, append-only repayment allocations (`penalty`, `overdue_interest`, `interest`, `principal`), idempotency keys, accrual runs, and immutable audit logs.
  - Repayment allocation runs oldest due instalment first (`due_date ASC, instalment_no ASC`), clearing `penalty` -> `overdue_interest` -> `interest` -> `principal`, closing the loan automatically when remaining outstanding hits zero, and rejecting pre-disbursement, future-dated, closed-loan, or overpayment requests with `422`.
- **Verification & Replay Strategy**:
  - Automated Jest and Supertest suites covering database triggers, BigInt/date parsing, flat/reducing/weekly/month-end schedules, RBAC and audit immutability, oldest-due-first allocation, duplicate/409 idempotency, 20 parallel distinct-key and 20 parallel same-key requests, plus a test-only lock-disabled (`DISABLE_LOAN_LOCK=1` + `REPAYMENT_TEST_DELAY_MS`) demonstration proving concurrency corruption without row locks.
  - Deterministic generator seeding >=200 borrowers across 3 loan products and 5,000 repayment events (~5% duplicates, ~5% out-of-order, plus controlled invalid cases), paired with a replay runner printing full reconciliation counts, rejection breakdown, trial balance, and per-loan receivable verification.
- **Security Safeguards**:
  - All database queries use parameterized SQL placeholders through raw `pg` without dynamic query interpolation, and every protected route enforces JWT verification and server-side role checks (`loan_officer`, `manager`, `auditor`).
  - Passwords are hashed with `bcryptjs`, and runtime secrets (`JWT_SECRET`, `DATABASE_URL`) are injected exclusively through environment variables with a cryptographically random in-memory fallback for non-configured local JWT signing.
  - Strict input validation rejects malformed rupee amounts, invalid calendar dates, out-of-range timestamps, and conflicting idempotency payloads before ledger state changes occur.
