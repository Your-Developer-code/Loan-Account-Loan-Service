const cron = require('node-cron');
const { pool, withTransaction } = require('./db');
const { divRoundHalfUp } = require('./money');
const { writeAuditLog } = require('./audit');
const { postTransaction } = require('./ledger');
const { loadLoanObligations } = require('./allocation');
const { ValidationError } = require('./errors');

function assertIsoDate(dateStr) {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    throw new ValidationError('as_of_date must be a YYYY-MM-DD string');
  }
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== m || dt.getUTCDate() !== d) {
    throw new ValidationError('as_of_date is not a valid calendar date');
  }
}

async function runAccrual({ asOfDate, userId = null }) {
  assertIsoDate(asOfDate);

  const loanRes = await pool.query(
    `SELECT DISTINCT l.id
     FROM loans l
     JOIN schedule_items si ON si.loan_id = l.id
     WHERE l.status = 'disbursed' AND si.due_date < $1
     ORDER BY l.id ASC`,
    [asOfDate]
  );

  let itemsChecked = 0;
  let penaltyAccruedCount = 0;
  let interestAccruedCount = 0;
  let totalPenaltyPaise = 0n;
  let totalInterestPaise = 0n;

  for (const row of loanRes.rows) {
    await withTransaction(async (client) => {
      const lRes = await client.query(
        `SELECT l.id, l.status, p.annual_rate_bps, p.penalty_daily_bps
         FROM loans l
         JOIN loan_products p ON p.id = l.product_id
         WHERE l.id = $1
         FOR UPDATE OF l`,
        [row.id.toString()]
      );
      if (lRes.rows.length === 0 || lRes.rows[0].status !== 'disbursed') {
        return;
      }
      const loan = lRes.rows[0];
      const { scheduleItems } = await loadLoanObligations(client, loan.id);

      const existingRes = await client.query(
        `SELECT ar.schedule_item_id, ar.kind
         FROM accrual_runs ar
         JOIN schedule_items si ON si.id = ar.schedule_item_id
         WHERE si.loan_id = $1 AND ar.as_of_date = $2`,
        [loan.id.toString(), asOfDate]
      );
      const existing = new Set(
        existingRes.rows.map((r) => `${r.schedule_item_id.toString()}:${r.kind}`)
      );

      for (const item of scheduleItems) {
        if (item.due_date >= asOfDate) continue;
        itemsChecked += 1;

        const overdueBase = item.principal_unpaid_paise + item.interest_unpaid_paise;
        if (overdueBase > 0n && loan.penalty_daily_bps > 0 && !existing.has(`${item.id}:penalty`)) {
          const penaltyPaise = divRoundHalfUp(
            overdueBase * BigInt(loan.penalty_daily_bps),
            10000n
          );
          if (penaltyPaise > 0n) {
            const tx = await postTransaction(client, {
              loanId: loan.id,
              type: 'accrual',
              valueDate: asOfDate,
              description: `Daily penalty accrual for loan ${loan.id} instalment ${item.instalment_no}`,
              entries: [
                { accountCode: 'LOAN_RECEIVABLE', side: 'debit', amountPaise: penaltyPaise },
                { accountCode: 'PENALTY_INCOME', side: 'credit', amountPaise: penaltyPaise },
              ],
            });
            await client.query(
              `INSERT INTO accrual_runs (schedule_item_id, as_of_date, kind, amount_paise, transaction_id)
               VALUES ($1, $2, 'penalty', $3, $4)`,
              [item.id.toString(), asOfDate, penaltyPaise.toString(), tx.transactionId.toString()]
            );
            await writeAuditLog(client, {
              userId,
              action: 'ACCRUAL_POSTED',
              entity: 'schedule_item',
              entityId: item.id,
              before: null,
              after: {
                loan_id: loan.id,
                as_of_date: asOfDate,
                kind: 'penalty',
                amount_paise: penaltyPaise,
                transaction_id: tx.transactionId,
              },
            });
            penaltyAccruedCount += 1;
            totalPenaltyPaise += penaltyPaise;
          }
        }

        if (
          item.principal_unpaid_paise > 0n &&
          loan.annual_rate_bps > 0 &&
          !existing.has(`${item.id}:interest`)
        ) {
          const overdueInterestPaise = divRoundHalfUp(
            item.principal_unpaid_paise * BigInt(loan.annual_rate_bps),
            10000n * 365n
          );
          if (overdueInterestPaise > 0n) {
            const tx = await postTransaction(client, {
              loanId: loan.id,
              type: 'accrual',
              valueDate: asOfDate,
              description: `Overdue interest accrual for loan ${loan.id} instalment ${item.instalment_no}`,
              entries: [
                { accountCode: 'LOAN_RECEIVABLE', side: 'debit', amountPaise: overdueInterestPaise },
                { accountCode: 'INTEREST_INCOME', side: 'credit', amountPaise: overdueInterestPaise },
              ],
            });
            await client.query(
              `INSERT INTO accrual_runs (schedule_item_id, as_of_date, kind, amount_paise, transaction_id)
               VALUES ($1, $2, 'interest', $3, $4)`,
              [
                item.id.toString(),
                asOfDate,
                overdueInterestPaise.toString(),
                tx.transactionId.toString(),
              ]
            );
            await writeAuditLog(client, {
              userId,
              action: 'ACCRUAL_POSTED',
              entity: 'schedule_item',
              entityId: item.id,
              before: null,
              after: {
                loan_id: loan.id,
                as_of_date: asOfDate,
                kind: 'interest',
                amount_paise: overdueInterestPaise,
                transaction_id: tx.transactionId,
              },
            });
            interestAccruedCount += 1;
            totalInterestPaise += overdueInterestPaise;
          }
        }
      }
    });
  }

  return {
    as_of_date: asOfDate,
    items_checked: itemsChecked,
    penalty_accrued_count: penaltyAccruedCount,
    interest_accrued_count: interestAccruedCount,
    total_penalty_paise: totalPenaltyPaise,
    total_interest_paise: totalInterestPaise,
  };
}

function startAccrualCron() {
  return cron.schedule(
    '5 0 * * *',
    async () => {
      const todayUtc = new Date().toISOString().slice(0, 10);
      try {
        await runAccrual({ asOfDate: todayUtc, userId: null });
      } catch (err) {
        console.error('Accrual cron failed:', err);
      }
    },
    { timezone: 'UTC' }
  );
}

module.exports = {
  runAccrual,
  startAccrualCron,
};
