# Loan Account & Ledger Service — Technical Write-Up

## 1. Data Model & Money Handling

### Schema Separation

The database schema cleanly separates operational loan state from accounting records and control tables:

| Category | Tables |
|----------|--------|
| **Operational** | `borrowers`, `loan_products`, `loans`, `schedule_items` |
| **Accounting** | `accounts`, `transactions`, `ledger_entries`, `repayment_allocations`, `accrual_runs` |
| **Control** | `users`, `idempotency_keys`, `audit_log` |

### Exact Money Arithmetic

All monetary values are stored in PostgreSQL as `BIGINT` **whole paise** (1/100 of a rupee), completely avoiding floating-point arithmetic:

- **`pg` type parser OID 20**: `BIGINT` columns are parsed into JavaScript `BigInt` for exact integer arithmetic.
- **`pg` type parser OID 1082**: `DATE` columns are returned as plain `'YYYY-MM-DD'` strings to avoid local-timezone date drift.
- **`toJsonSafe()`**: Recursively serializes `BigInt` values as strings in all API responses and stored idempotency payloads (since `JSON.stringify` throws on `BigInt`).
- **`parseRupeesToPaise("12000.50")`**: Validates input rupee strings against a strict two-decimal regex (`/^(\d+)(?:\.(\d{1,2}))?$/`) and returns a `BigInt` in paise.
- **`formatPaise()`**: Renders `BigInt` paise back into a human-readable rupee string.

### Schedule Computation

Both flat-rate and reducing-balance EMI schedules use **integer fixed-point math**:

- `SCALE = 10n ** 18n` provides 18 decimal digits of fixed-point precision.
- Reducing-balance EMI uses repeated integer multiplication for `(1+r)^n` with half-up rounding via `divRoundHalfUp`.
- **Final instalment absorption**: The final instalment always absorbs any integer remainder, so the sum of scheduled `principal_due_paise` equals the disbursed principal down to the last paisa.
- Frequencies: weekly (52 periods/year) and monthly (12 periods/year). Due dates computed in UTC with month-end clamping (e.g., Jan 31 → Feb 28).

---

## 2. Double-Entry Ledger, Idempotency & Concurrency

### Ledger Integrity

Every financial event writes a `transactions` header and balanced `ledger_entries` rows across four accounts: `CASH`, `LOAN_RECEIVABLE`, `INTEREST_INCOME`, `PENALTY_INCOME`.

- **Balances derived via `SUM(entries)`**: Account and loan balances are never stored as mutable counters; they are always derived by summing ledger entries.
- **Two-phase balance enforcement**:
  1. **JavaScript pre-check**: `postTransaction()` validates `debits === credits` before inserting any ledger entries.
  2. **Postgres deferred constraint**: A `DEFERRABLE INITIALLY DEFERRED` constraint trigger verifies `SUM(debits) = SUM(credits)` per `transaction_id` at `COMMIT`.
- **Append-only immutability**: Database triggers block `UPDATE`, `DELETE`, and `TRUNCATE` on `ledger_entries`, `repayment_allocations`, and `audit_log`, guaranteeing an immutable financial record.

### Repayment Posting Protocol

`postRepayment()` executes inside a single checked-out `pg` client transaction (`BEGIN` … `COMMIT`) in strict order:

1. **Acquire `SELECT ... FOR UPDATE`** on the `loans` row first — serializes concurrent repayments and accruals on the same loan.
2. **Idempotency check**: Look up `idempotency_keys` by `Idempotency-Key` + SHA-256 of the canonical request payload (`{loanId, amountPaise, paidAt}`).
   - Matching key + matching hash → replay the saved original response with header `Idempotent-Replay: true` (no new ledger entries).
   - Matching key + different payload → `409 Conflict`.
3. **Validation**:
   - Loan status must be `disbursed` (rejects `undisbursed_loan` / `closed_loan`).
   - `paid_at` must not be earlier than `disbursed_on` and must not be in the future (`invalid_paid_at`).
   - Repayment amount must not exceed total outstanding balance (`422 overpayment`).
4. **Allocation**: Oldest-due instalment first; within each instalment, strict component order: `penalty → overdue_interest → interest → principal`.
5. **Post ledger entries**:
   - `Dr CASH` for the full repayment amount.
   - `Cr LOAN_RECEIVABLE` for principal + accrued penalty + overdue interest (charges already recognized in income during accrual).
   - `Cr INTEREST_INCOME` for scheduled interest only.
6. **Insert `repayment_allocations`**, write `audit_log`, and commit the `idempotency_keys` record atomically — so client retries after network timeouts always return the exact committed result.
7. If outstanding reaches zero, `UPDATE loans SET status = 'closed'`.

---

## 3. 5,000-Event Replay & Accrual

### Daily Accrual Job

`runAccrual()` (cron `5 0 * * *` UTC, or on-demand via `POST /jobs/accrual`) evaluates overdue unpaid instalments (`due_date < as_of_date`) for each disbursed loan:

- **Daily penalty**: `overdue_base × penalty_daily_bps / 10000` → `Dr LOAN_RECEIVABLE / Cr PENALTY_INCOME`
- **Daily overdue interest**: `unpaid_principal × annual_rate_bps / 36500` → `Dr LOAN_RECEIVABLE / Cr INTEREST_INCOME`
- **Idempotency**: `UNIQUE(schedule_item_id, as_of_date, kind)` on `accrual_runs` prevents duplicate accrual for the same instalment/date/kind.
- **Locking**: Per-loan `FOR UPDATE OF l` serializes concurrent accrual runs.

### Synthetic Data & Replay

The seed generator creates:

- **3 users**: `officer1` (loan_officer), `manager1` (manager), `auditor1` (auditor)
- **3 products**: Weekly group reducing (18%), Monthly EMI reducing (24%), Monthly flat-rate (24%), all with 5 bps/day penalty
- **220 borrowers** across 6 villages with group assignments
- **300 loans**: 290 disbursed, 10 undisbursed
- **5,000 repayment events** containing:
  - ~250 exact duplicate idempotency keys
  - ~250 out-of-order arrivals (`paid_at` earlier than prior repayments on the same loan)
  - 50+ boundary/invalid events: `unknown_loan`, `undisbursed_loan`, `closed_loan`, `invalid_amount`, `invalid_paid_at`, `overpayment`
  - 5 payoff loans that transition to `closed` status, followed by a `closed_loan` rejection event

### Replay Verification

Replaying all 5,000 events through `postRepayment` verifies:

1. **Duplicate idempotency keys** are skipped and return saved responses without extra ledger entries.
2. **Out-of-order repayments** are posted with their historical `value_date` and flagged `out_of_order: true`.
3. **Global trial balance holds**: `total_debits_paise === total_credits_paise`.
4. **Per-loan reconciliation**: Every loan passes `LOAN_RECEIVABLE = disbursed_principal + accrued_charges − (principal + penalty + overdue_interest allocations)`.

### Typical Replay Report

```json
{
  "total_events": 5000,
  "unique_posted": 4695,
  "duplicates_skipped": 250,
  "out_of_order_handled": 250,
  "rejected_total": 55,
  "rejected_by_reason": {
    "closed_loan": 5,
    "unknown_loan": 10,
    "undisbursed_loan": 10,
    "invalid_amount": 10,
    "overpayment": 10,
    "invalid_paid_at": 10
  },
  "total_debits_paise": "696628270",
  "total_credits_paise": "696628270",
  "ledger_balanced": "YES",
  "per_loan_check": {
    "loans_checked": 300,
    "loans_passed": 300,
    "loans_mismatched": 0
  }
}
```

---

## 4. Correctness Properties Summary

| Property | Mechanism |
|----------|-----------|
| Exact money, no floating point | `BIGINT` paise + `BigInt` in JS + strict 2-decimal input parsing |
| Double-entry integrity | JS pre-check + Postgres deferred constraint trigger at `COMMIT` |
| Append-only immutability | Triggers on `ledger_entries`, `repayment_allocations`, `audit_log` |
| Concurrency safety | `SELECT ... FOR UPDATE` on loan row in repayment & accrual |
| Idempotent repayments | SHA-256 request hash per key; `409` on conflicting payload; replay on match |
| Idempotent accrual | `UNIQUE(schedule_item_id, as_of_date, kind)` on `accrual_runs` |
| Schedule exactness | Final instalment absorbs remainder; principal sum = disbursed principal |
| Per-loan reconciliation | `LOAN_RECEIVABLE = disbursed + accrued − allocations`, verified on replay |

---

## 5. What Would Be Done Differently With More Time

With additional time, out-of-order historical repayments would trigger an automated **compensating reversal-and-replay pipeline** from the backdated `value_date` forward, re-computing intermediate daily penalty/interest accruals and re-allocating subsequent payments deterministically, rather than keeping arrival-order allocations.

Additional enhancements would include:
- Loan closure automation when outstanding reaches zero (already partially implemented)
- Interest capitalization for moratorium periods
- SMS/email notifications on repayment and overdue events
- API rate limiting and request validation middleware
- Database connection pooling tuning for production load
- Automated database backups and point-in-time recovery