const { pool, withTransaction } = require('./db');
const { parseRupeesToPaise } = require('./money');
const { buildSchedule } = require('./schedule');
const { writeAuditLog } = require('./audit');
const { postTransaction } = require('./ledger');
const { loadLoanObligations } = require('./allocation');
const { ValidationError, NotFoundError, ConflictError, UnprocessableError } = require('./errors');

function parseValidDate(dateStr, fieldName) {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    throw new ValidationError(`${fieldName} must be a YYYY-MM-DD date string`);
  }
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== m || dt.getUTCDate() !== d) {
    throw new ValidationError(`${fieldName} is not a valid calendar date`);
  }
  return dateStr;
}

function parseId(value, label) {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return String(value);
  if (typeof value === 'string' && /^\d+$/.test(value) && BigInt(value) > 0n) return value;
  throw new ValidationError(`Invalid ${label}`);
}

async function createBorrower({ name, phone, village, groupId = null, userId = null }) {
  if (!name || typeof name !== 'string' || !name.trim()) {
    throw new ValidationError('Borrower name is required');
  }
  if (!phone || typeof phone !== 'string' || !phone.trim()) {
    throw new ValidationError('Borrower phone is required');
  }
  if (!village || typeof village !== 'string' || !village.trim()) {
    throw new ValidationError('Borrower village is required');
  }

  return withTransaction(async (client) => {
    const res = await client.query(
      `INSERT INTO borrowers (name, phone, village, group_id)
       VALUES ($1, $2, $3, $4)
       RETURNING id, name, phone, village, group_id, created_at`,
      [name.trim(), phone.trim(), village.trim(), groupId ? String(groupId).trim() : null]
    );
    const borrower = res.rows[0];
    await writeAuditLog(client, {
      userId,
      action: 'BORROWER_CREATED',
      entity: 'borrower',
      entityId: borrower.id,
      before: null,
      after: borrower,
    });
    return borrower;
  });
}

async function getBorrower(borrowerId) {
  const id = parseId(borrowerId, 'borrower_id');
  const res = await pool.query(
    'SELECT id, name, phone, village, group_id, created_at FROM borrowers WHERE id = $1',
    [id]
  );
  if (res.rows.length === 0) {
    throw new NotFoundError('Borrower not found', 'borrower_not_found');
  }
  return res.rows[0];
}

async function listProducts() {
  const res = await pool.query(
    `SELECT id, name, interest_type, frequency, annual_rate_bps, penalty_daily_bps
     FROM loan_products
     ORDER BY id ASC`
  );
  return res.rows;
}

async function createProduct({
  name,
  interestType,
  frequency,
  annualRateBps,
  penaltyDailyBps,
  userId = null,
}) {
  if (!name || typeof name !== 'string' || !name.trim()) {
    throw new ValidationError('Product name is required');
  }
  if (interestType !== 'flat' && interestType !== 'reducing') {
    throw new ValidationError('interest_type must be flat or reducing');
  }
  if (frequency !== 'weekly' && frequency !== 'monthly') {
    throw new ValidationError('frequency must be weekly or monthly');
  }
  if (!Number.isInteger(annualRateBps) || annualRateBps < 0) {
    throw new ValidationError('annual_rate_bps must be a non-negative integer');
  }
  if (!Number.isInteger(penaltyDailyBps) || penaltyDailyBps < 0) {
    throw new ValidationError('penalty_daily_bps must be a non-negative integer');
  }

  return withTransaction(async (client) => {
    let res;
    try {
      res = await client.query(
        `INSERT INTO loan_products (name, interest_type, frequency, annual_rate_bps, penalty_daily_bps)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, name, interest_type, frequency, annual_rate_bps, penalty_daily_bps`,
        [name.trim(), interestType, frequency, annualRateBps, penaltyDailyBps]
      );
    } catch (err) {
      if (err.code === '23505') {
        throw new ConflictError('Product name already exists', 'duplicate_product');
      }
      throw err;
    }
    const product = res.rows[0];
    await writeAuditLog(client, {
      userId,
      action: 'PRODUCT_CREATED',
      entity: 'loan_product',
      entityId: product.id,
      before: null,
      after: product,
    });
    return product;
  });
}

async function createLoan({
  borrowerId,
  productId,
  principalStr,
  termPeriods,
  firstDueDate,
  userId = null,
}) {
  const bId = parseId(borrowerId, 'borrower_id');
  const pId = parseId(productId, 'product_id');
  const principalPaise = parseRupeesToPaise(principalStr);
  if (principalPaise <= 0n) {
    throw new ValidationError('principal must be greater than zero');
  }
  if (!Number.isInteger(termPeriods) || termPeriods <= 0) {
    throw new ValidationError('term_periods must be a positive integer');
  }
  parseValidDate(firstDueDate, 'first_due_date');

  return withTransaction(async (client) => {
    const bRes = await client.query('SELECT id FROM borrowers WHERE id = $1', [bId]);
    if (bRes.rows.length === 0) {
      throw new NotFoundError('Borrower not found', 'borrower_not_found');
    }

    const pRes = await client.query(
      'SELECT id, interest_type, frequency, annual_rate_bps FROM loan_products WHERE id = $1',
      [pId]
    );
    if (pRes.rows.length === 0) {
      throw new NotFoundError('Loan product not found', 'product_not_found');
    }
    const product = pRes.rows[0];

    const items = buildSchedule({
      principalPaise,
      annualRateBps: product.annual_rate_bps,
      termPeriods,
      interestType: product.interest_type,
      frequency: product.frequency,
      firstDueDate,
    });

    const loanRes = await client.query(
      `INSERT INTO loans (borrower_id, product_id, principal_paise, term_periods, status, first_due_date)
       VALUES ($1, $2, $3, $4, 'created', $5)
       RETURNING id, borrower_id, product_id, principal_paise, term_periods, status, disbursed_on, first_due_date, created_at`,
      [bId, pId, principalPaise.toString(), termPeriods, firstDueDate]
    );
    const loan = loanRes.rows[0];

    const insertedItems = [];
    for (const item of items) {
      const sRes = await client.query(
        `INSERT INTO schedule_items (loan_id, instalment_no, due_date, principal_due_paise, interest_due_paise)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, loan_id, instalment_no, due_date, principal_due_paise, interest_due_paise`,
        [
          loan.id.toString(),
          item.instalment_no,
          item.due_date,
          item.principal_due_paise.toString(),
          item.interest_due_paise.toString(),
        ]
      );
      insertedItems.push(sRes.rows[0]);
    }

    await writeAuditLog(client, {
      userId,
      action: 'LOAN_CREATED',
      entity: 'loan',
      entityId: loan.id,
      before: null,
      after: loan,
    });

    return { loan, schedule_items: insertedItems };
  });
}

async function disburseLoan({ loanId, disbursedOn, userId = null }) {
  const id = parseId(loanId, 'loan_id');
  parseValidDate(disbursedOn, 'disbursed_on');

  return withTransaction(async (client) => {
    const loanRes = await client.query('SELECT * FROM loans WHERE id = $1 FOR UPDATE', [id]);
    if (loanRes.rows.length === 0) {
      throw new NotFoundError('Loan not found', 'unknown_loan');
    }
    const beforeLoan = loanRes.rows[0];
    if (beforeLoan.status !== 'created') {
      throw new UnprocessableError(
        `Loan cannot be disbursed from status "${beforeLoan.status}"`,
        'invalid_loan_status'
      );
    }

    const updRes = await client.query(
      `UPDATE loans SET status = 'disbursed', disbursed_on = $2
       WHERE id = $1
       RETURNING id, borrower_id, product_id, principal_paise, term_periods, status, disbursed_on, first_due_date, created_at`,
      [id, disbursedOn]
    );
    const updatedLoan = updRes.rows[0];

    const tx = await postTransaction(client, {
      loanId: updatedLoan.id,
      type: 'disbursement',
      valueDate: disbursedOn,
      description: `Disbursement for loan ${updatedLoan.id}`,
      entries: [
        { accountCode: 'LOAN_RECEIVABLE', side: 'debit', amountPaise: updatedLoan.principal_paise },
        { accountCode: 'CASH', side: 'credit', amountPaise: updatedLoan.principal_paise },
      ],
    });

    await writeAuditLog(client, {
      userId,
      action: 'LOAN_DISBURSED',
      entity: 'loan',
      entityId: updatedLoan.id,
      before: beforeLoan,
      after: { ...updatedLoan, transaction_id: tx.transactionId },
    });

    return { loan: updatedLoan, transaction_id: tx.transactionId };
  });
}

async function getLoanWithSchedule(loanId) {
  if (!/^\d+$/.test(String(loanId))) {
    throw new NotFoundError('Loan not found', 'unknown_loan');
  }
  const id = String(loanId);
  const res = await pool.query(
    `SELECT
       l.id, l.borrower_id, l.product_id, l.principal_paise, l.term_periods,
       l.status, l.disbursed_on, l.first_due_date, l.created_at,
       p.name AS product_name, p.interest_type, p.frequency, p.annual_rate_bps, p.penalty_daily_bps
     FROM loans l
     JOIN loan_products p ON p.id = l.product_id
     WHERE l.id = $1`,
    [id]
  );
  if (res.rows.length === 0) {
    throw new NotFoundError('Loan not found', 'unknown_loan');
  }
  const row = res.rows[0];
  const loan = {
    id: row.id,
    borrower_id: row.borrower_id,
    product_id: row.product_id,
    principal_paise: row.principal_paise,
    term_periods: row.term_periods,
    status: row.status,
    disbursed_on: row.disbursed_on,
    first_due_date: row.first_due_date,
    created_at: row.created_at,
  };
  const product = {
    id: row.product_id,
    name: row.product_name,
    interest_type: row.interest_type,
    frequency: row.frequency,
    annual_rate_bps: row.annual_rate_bps,
    penalty_daily_bps: row.penalty_daily_bps,
  };

  const { scheduleItems, totalOutstandingPaise } = await loadLoanObligations(pool, id);
  return {
    loan,
    product,
    schedule_items: scheduleItems,
    outstanding_paise: totalOutstandingPaise,
  };
}

module.exports = {
  createBorrower,
  getBorrower,
  listProducts,
  createProduct,
  createLoan,
  disburseLoan,
  getLoanWithSchedule,
};
