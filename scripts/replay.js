require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { pool, toJsonSafe } = require('../src/db');
const { postRepayment } = require('../src/repayments');
const { getTrialBalance } = require('../src/ledger');
const { runAccrual } = require('../src/accrual');

async function reconcileLoans() {
  const res = await pool.query(`
    SELECT
      l.id AS loan_id,
      l.status,
      l.principal_paise,
      COALESCE((
        SELECT SUM(CASE WHEN le.side = 'debit' THEN le.amount_paise ELSE -le.amount_paise END)
        FROM ledger_entries le
        JOIN accounts a ON a.id = le.account_id
        WHERE le.loan_id = l.id AND a.code = 'LOAN_RECEIVABLE'
      ), 0)::TEXT AS ledger_receivable_paise,
      COALESCE((
        SELECT SUM(ar.amount_paise)
        FROM accrual_runs ar
        JOIN schedule_items si ON si.id = ar.schedule_item_id
        WHERE si.loan_id = l.id
      ), 0)::TEXT AS accrued_charges_paise,
      COALESCE((
        SELECT SUM(ra.amount_paise)
        FROM repayment_allocations ra
        WHERE ra.loan_id = l.id
          AND ra.component IN ('principal', 'penalty', 'overdue_interest')
      ), 0)::TEXT AS applied_receivable_allocations_paise
    FROM loans l
    ORDER BY l.id ASC
  `);

  let passed = 0;
  const mismatches = [];

  for (const row of res.rows) {
    const ledgerReceivable = BigInt(row.ledger_receivable_paise);
    const disbursedPrincipal =
      row.status === 'disbursed' || row.status === 'closed' ? row.principal_paise : 0n;
    const accruedCharges = BigInt(row.accrued_charges_paise);
    const appliedAllocations = BigInt(row.applied_receivable_allocations_paise);

    // A3: receivable balance = disbursed principal + accrued charges - (principal + penalty + overdue_interest allocations).
    const expectedReceivable = disbursedPrincipal + accruedCharges - appliedAllocations;
    if (ledgerReceivable === expectedReceivable) {
      passed += 1;
    } else {
      mismatches.push({
        loan_id: row.loan_id.toString(),
        ledger_receivable_paise: ledgerReceivable.toString(),
        expected_receivable_paise: expectedReceivable.toString(),
      });
    }
  }

  return {
    loans_checked: res.rows.length,
    loans_passed: passed,
    loans_mismatched: mismatches.length,
    mismatches: mismatches.slice(0, 10),
  };
}

async function runReplay({
  eventsPath = path.join(__dirname, '..', 'data', 'events.json'),
  accrualAsOfDate = '2026-12-01',
  runAccrualFirst = true,
} = {}) {
  const raw = fs.readFileSync(eventsPath, 'utf8');
  const events = JSON.parse(raw);

  const officerRes = await pool.query(
    "SELECT id FROM users WHERE role IN ('loan_officer', 'manager') ORDER BY id ASC LIMIT 1"
  );
  const officerId = officerRes.rows.length > 0 ? officerRes.rows[0].id : null;

  let accrualSummary = null;
  if (runAccrualFirst && accrualAsOfDate) {
    accrualSummary = await runAccrual({ asOfDate: accrualAsOfDate, userId: officerId });
  }

  let uniquePosted = 0;
  let duplicatesSkipped = 0;
  let outOfOrderHandled = 0;
  let rejectedTotal = 0;
  const rejectedByReason = {};

  for (const ev of events) {
    try {
      const result = await postRepayment({
        loanId: ev.loan_id,
        idempotencyKey: ev.event_id,
        amountStr: ev.amount,
        paidAt: ev.paid_at,
        userId: officerId,
      });

      if (result.idempotentReplay) {
        duplicatesSkipped += 1;
      } else {
        uniquePosted += 1;
        if (result.outOfOrder) {
          outOfOrderHandled += 1;
        }
      }
    } catch (err) {
      rejectedTotal += 1;
      const reason = err.reason || 'other';
      rejectedByReason[reason] = (rejectedByReason[reason] || 0) + 1;
    }
  }

  const trialBalance = await getTrialBalance();
  const perLoanCheck = await reconcileLoans();

  return toJsonSafe({
    total_events: events.length,
    unique_posted: uniquePosted,
    duplicates_skipped: duplicatesSkipped,
    out_of_order_handled: outOfOrderHandled,
    rejected_total: rejectedTotal,
    rejected_by_reason: rejectedByReason,
    total_debits_paise: trialBalance.total_debits_paise,
    total_credits_paise: trialBalance.total_credits_paise,
    ledger_balanced: trialBalance.balanced ? 'YES' : 'NO',
    accrual_summary: accrualSummary,
    per_loan_check: perLoanCheck,
  });
}

if (require.main === module) {
  runReplay()
    .then(async (report) => {
      console.log('=== REPLAY REPORT ===');
      console.log(JSON.stringify(report, null, 2));
      await pool.end();
      if (report.ledger_balanced !== 'YES' || report.per_loan_check.loans_mismatched > 0) {
        process.exit(1);
      }
    })
    .catch(async (err) => {
      console.error('Replay failed:', err);
      await pool.end();
      process.exit(1);
    });
}

module.exports = {
  runReplay,
  reconcileLoans,
};
