# CONTEXT (static: do not edit during the build)

## Assignment: Task 8 - Loan Account & Ledger Service (Dvara internship)
Dataset: No external dataset. Generate synthetic data with your own script: at least 200 borrowers, three loan products (for example a weekly group loan, a monthly EMI loan, and a flat-rate loan), and 5,000 repayment events that include deliberate duplicates and out-of-order arrivals. Use invented data only.

Instructions:
1. Design the data model for borrowers, loan products, loans, repayment schedules, and ledger entries. State how money is stored (for example as whole paise rather than floating-point numbers) and what rounding rule you use.
2. Build a REST API to create borrowers and loans, disburse a loan, view the repayment schedule, and post a repayment. Support flat-rate and reducing-balance EMI schedules.
3. Implement a double-entry ledger. Every transaction posts balanced debit and credit entries, and balances are derived from the entries rather than stored separately.
4. Make repayment posting idempotent. The same request sent twice, or retried after a timeout, must post once. Explain how repeats are detected.
5. Make concurrent repayments safe. Two repayments on the same loan arriving at the same moment must not corrupt the balance. Show this with a test that fires parallel requests.
6. Add role-based access (loan officer, manager, auditor) and an audit trail recording who changed what and when.
7. Build a scheduled job that accrues interest and penalties on overdue instalments. Replay the 5,000 synthetic repayment events through the system and report whether the ledger balances at the end, and how many duplicate and out-of-order events were handled.

Deliverables: Code (API service, database schema, synthetic data generator); an OpenAPI specification and a Postman collection; automated tests showing that ledger entries balance, repeated requests post once, and parallel repayments leave a correct balance; a short write-up (~1 page) covering: the data model and how money is handled; how idempotency and concurrency were handled; the results of the 5,000-event replay; one thing that would be done differently with more time.

Submission: code and write-up together as a single zip (named SRN_NO.zip, e.g. 01FE23BCS001.zip) or a link to a shared repository, by replying to the assignment email, within 2 days of receiving it.

## Stack (locked)
Node.js 20+, Express, PostgreSQL 16, raw `pg` (no ORM), Jest + supertest, Docker Compose, node-cron (job also callable as a function), JWT for roles. No frontend.

## Locked design decisions
- **Money:** BIGINT paise in DB, BigInt in JS, never floats. Rounding: half-up to nearest paisa per instalment interest; the last instalment absorbs the remainder so totals are exact. API accepts rupee strings ("12000.50") and returns paise as strings.
- **Flat:** interest = P x annual_rate x years, split equally. Example: 12000 rupees, 24%, 6 months -> 2240 rupees/month (224000 paise).
- **Reducing:** EMI = P*r*(1+r)^n / ((1+r)^n - 1), r = periodic rate; interest each period on outstanding balance. Example: month-1 interest 24000 paise; EMI approx 2142.31 rupees (hand-calculated, tests must confirm). Weekly = 52 periods/year. Use integer fixed-point math, no Math.pow.
- **Ledger:** double-entry; every transaction's debits = credits, enforced in JS AND by a deferred DB constraint trigger at COMMIT. Balances = SUM(entries), never stored. ledger_entries append-only (trigger blocks UPDATE/DELETE/TRUNCATE); corrections via reversal transactions only. Accounts: CASH, LOAN_RECEIVABLE, INTEREST_INCOME, PENALTY_INCOME.
- **Accounting rules:**
  - Disbursement: Dr LOAN_RECEIVABLE principal / Cr CASH principal.
  - Repayment: Dr CASH total / Cr LOAN_RECEIVABLE principal part / Cr INTEREST_INCOME interest part / Cr PENALTY_INCOME penalty part (scheduled interest recognised when paid).
  - Accrual of overdue charges: Dr LOAN_RECEIVABLE / Cr PENALTY_INCOME (penalty) or Cr INTEREST_INCOME (overdue interest).
- **repayment_allocations** table (append-only): transaction_id, loan_id, schedule_item_id, component ('penalty'|'interest'|'principal'), amount_paise. Paid-per-instalment is derived from it. Allocation order: oldest due instalment first; within an instalment: penalty, then interest, then principal.
- **Known pitfalls:**
  - pg parses DATE into JS Date (timezone bug in India) -> `setTypeParser(1082, v => v)` to keep 'YYYY-MM-DD' strings.
  - pg parses int8 (ids, counts, money) as BigInt via `setTypeParser(20)` -> JSON.stringify throws on BigInt, so ALL API responses and stored idempotency bodies go through a `toJsonSafe` serializer (BigInt -> string). Pass BigInt query params as strings if pg rejects them.
- **Idempotency:** client sends Idempotency-Key (replay script uses event_id). Take the loan row lock FIRST, then INSERT the key (UNIQUE) in the SAME DB transaction as the ledger posting (atomic). Store a request hash: same key + same body -> return saved original response, post nothing; same key + different body -> 409.
- **Concurrency:** one transaction on one checked-out pg client (BEGIN/COMMIT on that client, never the pool), starting with SELECT ... FOR UPDATE on the loan row. Parallel test: ~20 simultaneous repayments on one loan with distinct keys, final balance exact; also 20 with the SAME key -> exactly one posting; also show the test failing when FOR UPDATE is removed.
- **Out-of-order:** event has event_id, loan_id, amount, paid_at. Duplicate = same event_id. Out-of-order = paid_at earlier than an already-posted event for that loan. Post anyway (append-only), allocate oldest-due-first, store paid_at as value_date, count it. Reject and count by reason: unknown loan, undisbursed loan, closed loan, invalid amount, overpayment beyond outstanding (422).
- **Accrual job:** takes asOfDate; for overdue unpaid instalments posts penalty (daily rate on overdue amount) and interest on overdue principal; idempotent per instalment per date (unique key). Run after the replay with an as-of date. Simple daily penalty is acceptable if time is short.
- **RBAC:** loan_officer creates borrowers/loans and posts repayments; manager does disbursement and officer actions; auditor read-only incl. audit log. audit_log records who, action, entity, before/after, timestamp.
- **Weekly "group" loan** = weekly-frequency product with optional group_id.
- **Tables:** users, borrowers, loan_products, loans, schedule_items, accounts, transactions, ledger_entries, repayment_allocations, idempotency_keys, audit_log.
- **Synthetic generator:** 200+ borrowers, 3 products, loans created first, 5,000 events with unique event_ids, ~5% duplicates, ~5% out-of-order, invented data only.
- **Replay report prints:** total events, unique posted, duplicates skipped, out-of-order handled, rejected by reason, total debits, total credits, balanced yes/no, per-loan check (receivable balance = principal + accrued charges - principal/penalty/interest allocations applied).

## Tool rules
- Google AI Studio generates code (complete files, one block per prompt).
- opencode does ONLY mechanical tasks on a git branch: install, docker up, run tests, print RAW test output and `git diff --stat`, commit after approval. It never edits critical files (ledger, repayment, idempotency, locking, accrual). On any failure it reports and stops.
- Tests are the source of truth. Critical tests must also be shown to FAIL when the protection is removed.
- README must state AI tool usage.

## Review checklist
Any floats? Last-instalment remainder fix? BEGIN/COMMIT on a single client (not the pool)? FOR UPDATE present and taken before the idempotency insert? Idempotency key inserted in the same transaction? Request-hash conflict returns 409? Debits = credits enforced in JS and DB? No UPDATE/DELETE on ledger_entries or repayment_allocations? DATE kept as strings? BigInt serialized safely in JSON and stored bodies? Weekly period math right? ORM sneaked in? Do tests assert what the task requires (ledger balance, repeat posts once, parallel balance correct)?
