CREATE TABLE IF NOT EXISTS users (
  id BIGSERIAL PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('loan_officer', 'manager', 'auditor')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS borrowers (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  village TEXT NOT NULL,
  group_id TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS loan_products (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  interest_type TEXT NOT NULL CHECK (interest_type IN ('flat', 'reducing')),
  frequency TEXT NOT NULL CHECK (frequency IN ('weekly', 'monthly')),
  annual_rate_bps INTEGER NOT NULL CHECK (annual_rate_bps >= 0),
  penalty_daily_bps INTEGER NOT NULL CHECK (penalty_daily_bps >= 0)
);

CREATE TABLE IF NOT EXISTS loans (
  id BIGSERIAL PRIMARY KEY,
  borrower_id BIGINT NOT NULL REFERENCES borrowers(id),
  product_id BIGINT NOT NULL REFERENCES loan_products(id),
  principal_paise BIGINT NOT NULL CHECK (principal_paise > 0),
  term_periods INTEGER NOT NULL CHECK (term_periods > 0),
  status TEXT NOT NULL DEFAULT 'created' CHECK (status IN ('created', 'disbursed', 'closed')),
  disbursed_on DATE NULL,
  first_due_date DATE NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS schedule_items (
  id BIGSERIAL PRIMARY KEY,
  loan_id BIGINT NOT NULL REFERENCES loans(id),
  instalment_no INTEGER NOT NULL CHECK (instalment_no > 0),
  due_date DATE NOT NULL,
  principal_due_paise BIGINT NOT NULL CHECK (principal_due_paise >= 0),
  interest_due_paise BIGINT NOT NULL CHECK (interest_due_paise >= 0),
  UNIQUE (loan_id, instalment_no)
);

CREATE TABLE IF NOT EXISTS accounts (
  id BIGSERIAL PRIMARY KEY,
  code TEXT NOT NULL UNIQUE
);

INSERT INTO accounts (code) VALUES
  ('CASH'),
  ('LOAN_RECEIVABLE'),
  ('INTEREST_INCOME'),
  ('PENALTY_INCOME')
ON CONFLICT (code) DO NOTHING;

CREATE TABLE IF NOT EXISTS transactions (
  id BIGSERIAL PRIMARY KEY,
  loan_id BIGINT NULL REFERENCES loans(id),
  type TEXT NOT NULL CHECK (type IN ('disbursement', 'repayment', 'accrual', 'reversal')),
  value_date DATE NOT NULL,
  paid_at TIMESTAMPTZ NULL,
  description TEXT NULL,
  reverses_transaction_id BIGINT NULL REFERENCES transactions(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE transactions ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ NULL;

CREATE TABLE IF NOT EXISTS ledger_entries (
  id BIGSERIAL PRIMARY KEY,
  transaction_id BIGINT NOT NULL REFERENCES transactions(id),
  account_id BIGINT NOT NULL REFERENCES accounts(id),
  side TEXT NOT NULL CHECK (side IN ('debit', 'credit')),
  amount_paise BIGINT NOT NULL CHECK (amount_paise > 0),
  loan_id BIGINT NULL REFERENCES loans(id)
);

CREATE TABLE IF NOT EXISTS repayment_allocations (
  id BIGSERIAL PRIMARY KEY,
  transaction_id BIGINT NOT NULL REFERENCES transactions(id),
  loan_id BIGINT NOT NULL REFERENCES loans(id),
  schedule_item_id BIGINT NOT NULL REFERENCES schedule_items(id),
  component TEXT NOT NULL CHECK (component IN ('penalty', 'overdue_interest', 'interest', 'principal')),
  amount_paise BIGINT NOT NULL CHECK (amount_paise > 0)
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  response_status INTEGER NOT NULL,
  response_body JSONB NOT NULL,
  loan_id BIGINT NULL REFERENCES loans(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS accrual_runs (
  id BIGSERIAL PRIMARY KEY,
  schedule_item_id BIGINT NOT NULL REFERENCES schedule_items(id),
  as_of_date DATE NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('penalty', 'interest')),
  amount_paise BIGINT NOT NULL CHECK (amount_paise > 0),
  transaction_id BIGINT NOT NULL REFERENCES transactions(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (schedule_item_id, as_of_date, kind)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NULL REFERENCES users(id),
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  before JSONB NULL,
  after JSONB NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ledger_entries_transaction_id ON ledger_entries(transaction_id);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_loan_id ON ledger_entries(loan_id);
CREATE INDEX IF NOT EXISTS idx_schedule_items_loan_id ON schedule_items(loan_id);
CREATE INDEX IF NOT EXISTS idx_transactions_loan_id ON transactions(loan_id);
CREATE INDEX IF NOT EXISTS idx_repayment_allocations_loan_id ON repayment_allocations(loan_id);
CREATE INDEX IF NOT EXISTS idx_repayment_allocations_schedule_item_id ON repayment_allocations(schedule_item_id);
CREATE INDEX IF NOT EXISTS idx_loans_borrower_id ON loans(borrower_id);
CREATE INDEX IF NOT EXISTS idx_audit_log_entity ON audit_log(entity, entity_id);

CREATE OR REPLACE FUNCTION prevent_append_only_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Table % is append-only; % is not allowed', TG_TABLE_NAME, TG_OP;
END;
$$ LANGUAGE plpgsql;

-- Protects ledger_entries from row updates or deletes to keep the ledger strictly append-only.
DROP TRIGGER IF EXISTS trg_ledger_entries_no_update_delete ON ledger_entries;
CREATE TRIGGER trg_ledger_entries_no_update_delete
  BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION prevent_append_only_mutation();

-- Protects ledger_entries from table truncation to keep the ledger strictly append-only.
DROP TRIGGER IF EXISTS trg_ledger_entries_no_truncate ON ledger_entries;
CREATE TRIGGER trg_ledger_entries_no_truncate
  BEFORE TRUNCATE ON ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION prevent_append_only_mutation();

-- Protects repayment_allocations from row updates or deletes to preserve allocation history.
DROP TRIGGER IF EXISTS trg_repayment_allocations_no_update_delete ON repayment_allocations;
CREATE TRIGGER trg_repayment_allocations_no_update_delete
  BEFORE UPDATE OR DELETE ON repayment_allocations
  FOR EACH ROW EXECUTE FUNCTION prevent_append_only_mutation();

-- Protects repayment_allocations from table truncation to preserve allocation history.
DROP TRIGGER IF EXISTS trg_repayment_allocations_no_truncate ON repayment_allocations;
CREATE TRIGGER trg_repayment_allocations_no_truncate
  BEFORE TRUNCATE ON repayment_allocations
  FOR EACH STATEMENT EXECUTE FUNCTION prevent_append_only_mutation();

-- Protects audit_log from row updates or deletes to guarantee an immutable audit trail.
DROP TRIGGER IF EXISTS trg_audit_log_no_update_delete ON audit_log;
CREATE TRIGGER trg_audit_log_no_update_delete
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION prevent_append_only_mutation();

-- Protects audit_log from table truncation to guarantee an immutable audit trail.
DROP TRIGGER IF EXISTS trg_audit_log_no_truncate ON audit_log;
CREATE TRIGGER trg_audit_log_no_truncate
  BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION prevent_append_only_mutation();

CREATE OR REPLACE FUNCTION check_ledger_transaction_balanced()
RETURNS TRIGGER AS $$
DECLARE
  debit_sum NUMERIC;
  credit_sum NUMERIC;
BEGIN
  SELECT
    COALESCE(SUM(CASE WHEN side = 'debit' THEN amount_paise ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN side = 'credit' THEN amount_paise ELSE 0 END), 0)
  INTO debit_sum, credit_sum
  FROM ledger_entries
  WHERE transaction_id = NEW.transaction_id;

  IF debit_sum <> credit_sum THEN
    RAISE EXCEPTION 'Unbalanced ledger transaction %: debits (%) <> credits (%)',
      NEW.transaction_id, debit_sum, credit_sum;
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

-- Protects double-entry integrity by verifying SUM(debits) = SUM(credits) per transaction_id at COMMIT.
DROP TRIGGER IF EXISTS trg_ledger_entries_balanced ON ledger_entries;
CREATE CONSTRAINT TRIGGER trg_ledger_entries_balanced
  AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_ledger_transaction_balanced();
