const { pool } = require('./db');
const { ValidationError, NotFoundError } = require('./errors');

const REQUIRED_ACCOUNTS = ['CASH', 'LOAN_RECEIVABLE', 'INTEREST_INCOME', 'PENALTY_INCOME'];

async function getAccountIds(client = pool) {
  const res = await client.query('SELECT id, code FROM accounts');
  const map = {};
  for (const row of res.rows) {
    map[row.code] = row.id;
  }
  for (const code of REQUIRED_ACCOUNTS) {
    if (map[code] === undefined) {
      throw new Error(`Missing required ledger account: ${code}`);
    }
  }
  return map;
}

async function postTransaction(
  client,
  {
    loanId = null,
    type,
    valueDate,
    paidAt = null,
    description = null,
    reversesTransactionId = null,
    entries,
  }
) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new ValidationError('Ledger transaction requires at least one entry');
  }

  let debitTotal = 0n;
  let creditTotal = 0n;
  for (const entry of entries) {
    if (typeof entry.amountPaise !== 'bigint' || entry.amountPaise <= 0n) {
      throw new ValidationError('Ledger entry amountPaise must be a positive BigInt');
    }
    if (entry.side === 'debit') {
      debitTotal += entry.amountPaise;
    } else if (entry.side === 'credit') {
      creditTotal += entry.amountPaise;
    } else {
      throw new ValidationError(`Invalid ledger side: ${entry.side}`);
    }
  }

  // Enforce double-entry balance in JS prior to DB deferred constraint check at COMMIT.
  if (debitTotal !== creditTotal) {
    throw new ValidationError(
      `Unbalanced ledger transaction: debits ${debitTotal} != credits ${creditTotal}`
    );
  }

  const accountIds = await getAccountIds(client);
  const txRes = await client.query(
    `INSERT INTO transactions (loan_id, type, value_date, paid_at, description, reverses_transaction_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id`,
    [
      loanId === null || loanId === undefined ? null : String(loanId),
      type,
      valueDate,
      paidAt,
      description,
      reversesTransactionId === null || reversesTransactionId === undefined
        ? null
        : String(reversesTransactionId),
    ]
  );
  const transactionId = txRes.rows[0].id;

  const inserted = [];
  for (const entry of entries) {
    const accountId = accountIds[entry.accountCode];
    if (accountId === undefined) {
      throw new ValidationError(`Unknown account code: ${entry.accountCode}`);
    }
    const entryLoanId = entry.loanId !== undefined ? entry.loanId : loanId;
    const eRes = await client.query(
      `INSERT INTO ledger_entries (transaction_id, account_id, side, amount_paise, loan_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, transaction_id, account_id, side, amount_paise, loan_id`,
      [
        String(transactionId),
        String(accountId),
        entry.side,
        entry.amountPaise.toString(),
        entryLoanId === null || entryLoanId === undefined ? null : String(entryLoanId),
      ]
    );
    inserted.push({ ...eRes.rows[0], account_code: entry.accountCode });
  }

  return { transactionId, entries: inserted };
}

async function getLoanLedger(loanId) {
  if (!/^\d+$/.test(String(loanId))) {
    throw new NotFoundError('Loan not found', 'unknown_loan');
  }
  const loanRes = await pool.query('SELECT id FROM loans WHERE id = $1', [String(loanId)]);
  if (loanRes.rows.length === 0) {
    throw new NotFoundError('Loan not found', 'unknown_loan');
  }

  const txRes = await pool.query(
    `SELECT id, loan_id, type, value_date, paid_at, description, reverses_transaction_id, created_at
     FROM transactions
     WHERE loan_id = $1
     ORDER BY value_date ASC, id ASC`,
    [String(loanId)]
  );

  const entriesRes = await pool.query(
    `SELECT le.id, le.transaction_id, a.code AS account_code, le.side, le.amount_paise, le.loan_id
     FROM ledger_entries le
     JOIN accounts a ON a.id = le.account_id
     WHERE le.loan_id = $1
     ORDER BY le.id ASC`,
    [String(loanId)]
  );

  const debits = { CASH: 0n, LOAN_RECEIVABLE: 0n, INTEREST_INCOME: 0n, PENALTY_INCOME: 0n };
  const credits = { CASH: 0n, LOAN_RECEIVABLE: 0n, INTEREST_INCOME: 0n, PENALTY_INCOME: 0n };

  for (const row of entriesRes.rows) {
    if (row.side === 'debit') {
      debits[row.account_code] += row.amount_paise;
    } else {
      credits[row.account_code] += row.amount_paise;
    }
  }

  // Derive balances from ledger entries: debit-normal for assets, credit-normal for income.
  const balances = {
    CASH: debits.CASH - credits.CASH,
    LOAN_RECEIVABLE: debits.LOAN_RECEIVABLE - credits.LOAN_RECEIVABLE,
    INTEREST_INCOME: credits.INTEREST_INCOME - debits.INTEREST_INCOME,
    PENALTY_INCOME: credits.PENALTY_INCOME - debits.PENALTY_INCOME,
  };

  return {
    loan_id: loanRes.rows[0].id,
    transactions: txRes.rows,
    entries: entriesRes.rows,
    balances,
  };
}

async function getTrialBalance() {
  const res = await pool.query(
    `SELECT
       a.code,
       COALESCE(SUM(CASE WHEN le.side = 'debit' THEN le.amount_paise ELSE 0 END), 0)::TEXT AS debits_paise,
       COALESCE(SUM(CASE WHEN le.side = 'credit' THEN le.amount_paise ELSE 0 END), 0)::TEXT AS credits_paise
     FROM accounts a
     LEFT JOIN ledger_entries le ON le.account_id = a.id
     GROUP BY a.id, a.code
     ORDER BY a.code ASC`
  );

  let totalDebits = 0n;
  let totalCredits = 0n;
  const accounts = res.rows.map((r) => {
    const d = BigInt(r.debits_paise);
    const c = BigInt(r.credits_paise);
    totalDebits += d;
    totalCredits += c;
    return {
      code: r.code,
      debits_paise: d,
      credits_paise: c,
      net_paise: d - c,
    };
  });

  return {
    accounts,
    total_debits_paise: totalDebits,
    total_credits_paise: totalCredits,
    balanced: totalDebits === totalCredits,
  };
}

module.exports = {
  getAccountIds,
  postTransaction,
  getLoanLedger,
  getTrialBalance,
};
