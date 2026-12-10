# Loan Account & Ledger Service — Technical Write-Up

## 1. Data Model & Money Handling

The schema separates operational loan state (`borrowers`, `loan_products`, `loans`, `schedule_items`) from accounting records (`accounts`, `transactions`, `ledger_entries`, `repayment_allocations`, `accrual_runs`) and control tables (`users`, `idempotency_keys`, `audit_log`).

All monetary values are stored in PostgreSQL as `BIGINT` whole paise and parsed into JavaScript `BigInt` via `pg` type parser OID `20`, completely avoiding floating-point arithmetic. `DATE` columns (OID `1082`) are returned as plain `'YYYY-MM-DD'` strings to avoid local-timezone date drift, and all API responses and stored idempotency payloads pass through `toJsonSafe` to serialize `BigInt` values as strings.

Input rupee strings (e.g. `"12000.50"`) are validated against a strict two-decimal regex (`parseRupeesToPaise`). Both flat-rate and reducing-balance EMI schedules use integer fixed-point math (`SCALE = 10n ** 18n`, repeated integer multiplication for $(1+r)^n$, and half-up rounding via `divRoundHalfUp`). The final instalment always absorbs any integer remainder so the sum of scheduled principal equals the disbursed principal down to the last paisa.

## 2. Double-Entry Ledger, Idempotency & Concurrency

Every financial event writes a `transactions` header and balanced `ledger_entries` rows across `CASH`, `LOAN_RECEIVABLE`, `INTEREST_INCOME`, and `PENALTY_INCOME`. Account and loan balances are derived strictly via `SUM(entries)` rather than stored as mutable counters. Database triggers enforce append-only immutability on `ledger_entries`, `repayment_allocations`, and `audit_log` (blocking `UPDATE`, `DELETE`, and `TRUNCATE`), while a `DEFERRABLE INITIALLY DEFERRED` constraint trigger verifies `SUM(debits) = SUM(credits)` per transaction at `COMMIT`.

Repayment posting executes inside a single checked-out `pg` client transaction (`BEGIN` ... `COMMIT`) in strict order:
1. Acquire `SELECT ... FOR UPDATE` on the `loans` row first, serializing concurrent repayments and accruals on the same loan.
2. Check `idempotency_keys` inside the transaction: matching key + SHA-256 request hash replays the saved original response (`Idempotent-Replay: true`) without posting; matching key + different payload returns `409 Conflict`.
3. Validate loan status (`disbursed`), `paid_at` bounds (not prior to `disbursed_on`, not in the future), and total outstanding balance (`422` on overpayment).
4. Allocate oldest-due instalment first in strict component order: `penalty -> overdue_interest -> interest -> principal`.
5. Credit `LOAN_RECEIVABLE` for principal + accrued penalty/overdue interest (already recognized in income during accrual), credit `INTEREST_INCOME` for scheduled interest only, insert `repayment_allocations`, write `audit_log`, and commit the `idempotency_keys` record atomically so client retries after timeouts always return the exact committed result.

## 3. 5,000-Event Replay & Accrual

The daily accrual job (`runAccrual`) evaluates overdue unpaid instalments (`due_date < as_of_date`), posting daily penalty on overdue scheduled dues and daily interest on overdue principal (`Dr LOAN_RECEIVABLE / Cr PENALTY_INCOME` or `Cr INTEREST_INCOME`). A `UNIQUE(schedule_item_id, as_of_date, kind)` constraint on `accrual_runs` makes accrual runs idempotent per instalment and date.

The synthetic generator creates 3 products (weekly group reducing loan, monthly EMI reducing loan, and monthly flat-rate loan), 220 borrowers, 300 loans (290 disbursed, 10 undisbursed), and 5,000 repayment events containing ~250 exact duplicate keys, ~250 out-of-order arrivals (`paid_at` earlier than prior repayments on the same loan), and 50+ boundary/invalid events (`unknown_loan`, `undisbursed_loan`, `closed_loan`, `invalid_amount`, `invalid_paid_at`, `overpayment`). Replaying all 5,000 events through `postRepayment` verifies:
- Duplicate keys are skipped and return saved responses without extra ledger entries.
- Out-of-order repayments are posted with their historical `value_date` and flagged `out_of_order: true`.
- Global trial balance holds (`total_debits_paise === total_credits_paise`) and every loan passes the per-loan reconciliation check: `LOAN_RECEIVABLE = disbursed_principal + accrued_charges - (principal + penalty + overdue_interest allocations)`.

## 4. What Would Be Done Differently With More Time

With additional time, out-of-order historical repayments would trigger an automated compensating reversal-and-replay pipeline from the backdated `value_date` forward, re-computing intermediate daily penalty/interest accruals and re-allocating subsequent payments deterministically rather than keeping arrival-order allocations.
