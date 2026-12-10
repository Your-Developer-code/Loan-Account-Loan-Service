const crypto = require('crypto');
const { withTransaction, toJsonSafe } = require('./db');
const { parseRupeesToPaise } = require('./money');
const { writeAuditLog } = require('./audit');
const { postTransaction } = require('./ledger');
const { loadLoanObligations, computeAllocation } = require('./allocation');
const { ValidationError, NotFoundError, ConflictError, UnprocessableError } = require('./errors');

function normalizePaidAt(paidAt) {
  if (typeof paidAt !== 'string' || !paidAt.trim()) {
    const err = new ValidationError('paid_at must be a date or ISO timestamp string');
    err.reason = 'invalid_paid_at';
    throw err;
  }
  const raw = paidAt.trim();
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(raw)
    ? new Date(`${raw}T00:00:00.000Z`)
    : new Date(raw);

  if (Number.isNaN(parsed.getTime())) {
    const err = new ValidationError(`Invalid paid_at value: "${paidAt}"`);
    err.reason = 'invalid_paid_at';
    throw err;
  }
  const paidAtIso = parsed.toISOString();
  const valueDate = paidAtIso.slice(0, 10);
  return { paidAtDate: parsed, paidAtIso, valueDate };
}

function parseLoanId(loanId) {
  if (typeof loanId === 'bigint') return loanId.toString();
  if (typeof loanId === 'number' && Number.isInteger(loanId) && loanId > 0) return String(loanId);
  if (typeof loanId === 'string' && /^\d+$/.test(loanId) && BigInt(loanId) > 0n) return loanId;
  throw new NotFoundError('Loan not found', 'unknown_loan');
}

async function postRepayment({ loanId, idempotencyKey, amountStr, paidAt, userId = null }) {
  if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
    throw new ValidationError('Idempotency-Key is required');
  }
  const cleanKey = idempotencyKey.trim();
  const id = parseLoanId(loanId);

  let amountPaise;
  try {
    amountPaise = parseRupeesToPaise(amountStr);
  } catch (err) {
    err.reason = 'invalid_amount';
    throw err;
  }
  if (amountPaise <= 0n) {
    const err = new ValidationError('Repayment amount must be greater than zero');
    err.reason = 'invalid_amount';
    throw err;
  }

  const { paidAtDate, paidAtIso, valueDate } = normalizePaidAt(paidAt);
  const canonicalPayload = JSON.stringify({
    loanId: id,
    amountPaise: amountPaise.toString(),
    paidAt: paidAtIso,
  });
  const requestHash = crypto.createHash('sha256').update(canonicalPayload).digest('hex');

  return withTransaction(async (client) => {
    const skipLock =
      process.env.NODE_ENV === 'test' && process.env.DISABLE_LOAN_LOCK === '1';

    // Serialize concurrent repayments by locking the loan row FIRST (unless disabled in test demo).
    const loanQuery = skipLock
      ? 'SELECT * FROM loans WHERE id = $1'
      : 'SELECT * FROM loans WHERE id = $1 FOR UPDATE';
    const loanRes = await client.query(loanQuery, [id]);
    if (loanRes.rows.length === 0) {
      throw new NotFoundError('Loan not found', 'unknown_loan');
    }
    const loan = loanRes.rows[0];

    // Check idempotency key inside the same transaction after acquiring the loan lock.
    const idemRes = await client.query(
      'SELECT request_hash, response_status, response_body FROM idempotency_keys WHERE key = $1',
      [cleanKey]
    );
    if (idemRes.rows.length > 0) {
      const existing = idemRes.rows[0];
      if (existing.request_hash !== requestHash) {
        throw new ConflictError(
          'Idempotency-Key already used with a different request payload',
          'idempotency_conflict'
        );
      }
      return {
        status: existing.response_status,
        body: existing.response_body,
        idempotentReplay: true,
        outOfOrder: false,
      };
    }

    if (loan.status === 'created') {
      throw new UnprocessableError('Loan is not disbursed', 'undisbursed_loan');
    }
    if (loan.status === 'closed') {
      throw new UnprocessableError('Loan is already closed', 'closed_loan');
    }

    // Reject paid_at earlier than disbursed_on or in the future (A6).
    if ((loan.disbursed_on && valueDate < loan.disbursed_on) || paidAtDate.getTime() > Date.now()) {
      throw new UnprocessableError(
        'paid_at cannot be earlier than disbursed_on or in the future',
        'invalid_paid_at'
      );
    }

    const { scheduleItems, totalOutstandingPaise } = await loadLoanObligations(client, loan.id);

    // Optional test-only delay right after loading obligations to expose lockless race conditions (A5).
    if (process.env.NODE_ENV === 'test' && process.env.REPAYMENT_TEST_DELAY_MS) {
      const delayMs = Number(process.env.REPAYMENT_TEST_DELAY_MS);
      if (Number.isFinite(delayMs) && delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }

    const { allocations, totals } = computeAllocation(scheduleItems, amountPaise);

    // Detect out-of-order arrival relative to previously posted repayments on this loan.
    const priorRes = await client.query(
      `SELECT MAX(paid_at) AS max_paid_at, MAX(value_date) AS max_value_date
       FROM transactions
       WHERE loan_id = $1 AND type = 'repayment'`,
      [loan.id.toString()]
    );
    const prior = priorRes.rows[0];
    let outOfOrder = false;
    if (prior.max_paid_at) {
      outOfOrder = paidAtDate.getTime() < new Date(prior.max_paid_at).getTime();
    } else if (prior.max_value_date) {
      outOfOrder = valueDate < prior.max_value_date;
    }

    // Post repayment ledger entries (A2): Cr LOAN_RECEIVABLE for principal + accrued charges, Cr INTEREST_INCOME for scheduled interest only.
    const receivableCredit =
      totals.principal_paise + totals.penalty_paise + totals.overdue_interest_paise;
    const interestIncomeCredit = totals.interest_paise;

    const entries = [{ accountCode: 'CASH', side: 'debit', amountPaise }];
    if (receivableCredit > 0n) {
      entries.push({ accountCode: 'LOAN_RECEIVABLE', side: 'credit', amountPaise: receivableCredit });
    }
    if (interestIncomeCredit > 0n) {
      entries.push({
        accountCode: 'INTEREST_INCOME',
        side: 'credit',
        amountPaise: interestIncomeCredit,
      });
    }

    const tx = await postTransaction(client, {
      loanId: loan.id,
      type: 'repayment',
      valueDate,
      paidAt: paidAtIso,
      description: `Repayment on loan ${loan.id} (key=${cleanKey})`,
      entries,
    });

    for (const alloc of allocations) {
      await client.query(
        `INSERT INTO repayment_allocations (transaction_id, loan_id, schedule_item_id, component, amount_paise)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          tx.transactionId.toString(),
          loan.id.toString(),
          alloc.schedule_item_id.toString(),
          alloc.component,
          alloc.amount_paise.toString(),
        ]
      );
    }

    const remainingOutstandingPaise = totalOutstandingPaise - amountPaise;
    let newStatus = loan.status;
    if (remainingOutstandingPaise === 0n) {
      await client.query("UPDATE loans SET status = 'closed' WHERE id = $1", [loan.id.toString()]);
      newStatus = 'closed';
    }

    await writeAuditLog(client, {
      userId,
      action: 'REPAYMENT_POSTED',
      entity: 'loan',
      entityId: loan.id,
      before: { status: loan.status, outstanding_paise: totalOutstandingPaise },
      after: {
        status: newStatus,
        outstanding_paise: remainingOutstandingPaise,
        transaction_id: tx.transactionId,
        amount_paise: amountPaise,
        out_of_order: outOfOrder,
      },
    });

    if (newStatus === 'closed') {
      await writeAuditLog(client, {
        userId,
        action: 'LOAN_CLOSED',
        entity: 'loan',
        entityId: loan.id,
        before: { status: loan.status },
        after: { status: 'closed', transaction_id: tx.transactionId },
      });
    }

    const responseBody = toJsonSafe({
      transaction_id: tx.transactionId,
      loan_id: loan.id,
      amount_paise: amountPaise,
      value_date: valueDate,
      paid_at: paidAtIso,
      out_of_order: outOfOrder,
      loan_status: newStatus,
      remaining_outstanding_paise: remainingOutstandingPaise,
      totals,
      allocations,
    });

    // Store idempotency record in the same transaction so timeout retries return the committed result.
    await client.query(
      `INSERT INTO idempotency_keys (key, request_hash, response_status, response_body, loan_id)
       VALUES ($1, $2, 201, $3::jsonb, $4)`,
      [cleanKey, requestHash, JSON.stringify(responseBody), loan.id.toString()]
    );

    return {
      status: 201,
      body: responseBody,
      idempotentReplay: false,
      outOfOrder,
    };
  });
}

module.exports = {
  postRepayment,
};
