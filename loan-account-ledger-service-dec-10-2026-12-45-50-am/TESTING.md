# Loan Account & Ledger Service — Postman Testing Guide

## Prerequisites

1. Docker and Docker Compose installed
2. Postman Desktop App installed (Postman Web cannot reach `localhost:3000` without the Desktop Agent)
3. Project cloned/extracted to your machine

## Step 1: Start the API Stack

```bash
# From the project root
cp .env.example .env
docker compose down -v 2>/dev/null
docker compose up --build -d
```

Wait for the database to become healthy, then verify:

```bash
curl -s http://localhost:3000/health
# Expected: {"status":"ok"}
```

## Step 2: Import the Postman Collection

1. Open Postman Desktop App
2. Click **Import** → **Upload Files**
3. Select `postman_collection.json` from the project root
4. The collection **"Loan Account & Ledger Service"** appears in your sidebar

## Step 3: Verify Auto-Save Is Working (Critical)

Open the **Postman Console** before running requests:

- Menu: **View → Show Postman Console** (or press `Ctrl+Alt+C`)
- Keep the Console window open while running requests

Run Requests 1–3 in order. In the Console you should see:

```
[AUTO-SAVE] officerToken saved to collection + environment variables
[AUTO-SAVE] managerToken saved to collection + environment variables
[AUTO-SAVE] auditorToken saved to collection + environment variables
```

Then check the **Variables** tab of the collection — `officerToken`, `managerToken`, `auditorToken` should show values in **Current Value**.

**If auto-save does NOT work:** Manually copy each `token` from the login response body into the Variables tab Current Value, then click Save.

## Step 4: Set Collection Variables

Click on the collection → **Variables** tab. Verify:

| Variable | Current Value |
|----------|---------------|
| `baseUrl` | `http://localhost:3000` |
| `productId` | `3` (Flat Rate Loan) |
| `officerToken` | *(auto-saved after Request 1)* |
| `managerToken` | *(auto-saved after Request 2)* |
| `auditorToken` | *(auto-saved after Request 3)* |
| `borrowerId` | *(auto-saved after Request 5)* |
| `loanId` | *(auto-saved after Request 6)* |
| `idempotencyKey` | `postman-rep-001` |

**Click Save** after verifying.

## Step 5: Run Requests 1–13 in Order

Click **Send** on each request, one at a time, in numerical order:

| # | Request | Expected Status | What to Verify |
|---|---------|-----------------|----------------|
| 1 | Login Officer | 200 OK | JWT token in response body |
| 2 | Login Manager | 200 OK | JWT token in response body |
| 3 | Login Auditor | 200 OK | JWT token in response body |
| 4 | List Products | 200 OK | Returns 3 products |
| 5 | Create Borrower | 201 Created | Returns borrower `id` |
| 6 | Create Loan | 201 Created | Returns `loan.id` + 6 schedule items |
| 7 | Disburse Loan (Manager) | 200 OK | `status: "disbursed"` |
| 8 | View Schedule | 200 OK | Returns 6 instalments |
| 9 | Post Repayment (Idempotent) | 201 Created | Send **twice** — 2nd time shows `Idempotent-Replay: true` header |
| 10 | View Loan Ledger | 200 OK | Returns ledger entries |
| 11 | Trigger Accrual Job (Manager) | 200 OK | Runs accrual, returns counts |
| 12 | Trial Balance | 200 OK | `"balanced": true` |
| 13 | Audit Logs (Auditor) | 200 OK | Returns audit trail |

## Step 6: Verify Key Behaviors

- **Request 9 (Idempotency):** Send once → 201 Created. Send again with same `Idempotency-Key` → response includes header `Idempotent-Replay: true` and same `transaction_id`.
- **Request 12 (Trial Balance):** `total_debits_paise === total_credits_paise` and `balanced: true`.
- **RBAC:** Only manager can disburse (Request 7). Officer attempting disburse → 403 Forbidden.

## Troubleshooting

| Problem | Fix |
|---------|-----|
| Auto-save tokens not appearing | Open Postman Console (`Ctrl+Alt+C`), re-run Request 1, check for `[AUTO-SAVE]` or `[ERROR]` messages. Manually copy tokens to Variables tab if needed. |
| 401 Unauthorized on requests 4–6 | `officerToken` is empty. Re-run Request 1 and confirm token saved. |
| 404 Not Found on requests 7–10 | `loanId` is empty. Re-run Request 5 and 6 to save `borrowerId` and `loanId`. |
| Requests fail with connection error | Verify Docker API is running: `curl -s http://localhost:3000/health` |

## Expected Final State

- All 13 requests return 200/201 (except idempotent replay on 2nd send of Request 9)
- Trial Balance shows `balanced: true`
- Ledger entries are append-only (no UPDATE/DELETE/TRUNCATE possible)
