# Loan Account & Ledger Service

A double-entry loan account, schedule, repayment, and overdue accrual service built with Node.js 20, Express, and PostgreSQL 16 (`pg`, no ORM).

## Quick Start (Docker Compose)

Start PostgreSQL 16 (`loan_ledger` + `loan_ledger_test`) and the Node API service:

```bash
docker compose up --build -d
```

Seed synthetic data (3 users, 3 loan products, 220 borrowers, 300 loans, and 5,000 events) and run the 5,000-event replay:

```bash
docker compose exec api npm run db:seed
docker compose exec api npm run replay
```

To reset the database volume for a fresh seed and replay run:

```bash
docker compose down -v && docker compose up --build -d
```

## Local Development & Tests

1. Copy `.env.example` to `.env` and ensure PostgreSQL is running (`docker compose up -d db`).
2. Install dependencies and migrate both databases:

```bash
npm install
npm run db:migrate
NODE_ENV=test npm run db:migrate
```

3. Run all automated Jest & Supertest suites:

```bash
npm test
```

4. Run the API server locally:

```bash
npm start
```

## Seeded Demo Credentials

| Username | Role | Password |
| --- | --- | --- |
| `officer1` | `loan_officer` | `demo-pass-123` (or `SEED_DEFAULT_PASSWORD`) |
| `manager1` | `manager` | `demo-pass-123` |
| `auditor1` | `auditor` | `demo-pass-123` |

## API & Documentation

- OpenAPI 3.0 spec: `openapi.yaml` (also served at `GET /openapi.yaml`)
- Postman collection: `postman_collection.json`
- Technical write-up: `WRITEUP.md`
- Cloud deployment: `render.yaml` (Render Blueprint for PostgreSQL 16 + Docker web service)
