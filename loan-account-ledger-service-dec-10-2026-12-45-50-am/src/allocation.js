const { UnprocessableError } = require('./errors');

async function loadLoanObligations(client, loanId) {
  const itemRes = await client.query(
    `SELECT id, instalment_no, due_date, principal_due_paise, interest_due_paise
     FROM schedule_items
     WHERE loan_id = $1
     ORDER BY due_date ASC, instalment_no ASC`,
    [String(loanId)]
  );

  const allocRes = await client.query(
    `SELECT schedule_item_id, component, COALESCE(SUM(amount_paise), 0)::TEXT AS total_paise
     FROM repayment_allocations
     WHERE loan_id = $1
     GROUP BY schedule_item_id, component`,
    [String(loanId)]
  );

  // Read accrued penalty and overdue interest directly from accrual_runs.amount_paise (A4).
  const accrualRes = await client.query(
    `SELECT ar.schedule_item_id, ar.kind, COALESCE(SUM(ar.amount_paise), 0)::TEXT AS total_paise
     FROM accrual_runs ar
     JOIN schedule_items si ON si.id = ar.schedule_item_id
     WHERE si.loan_id = $1
     GROUP BY ar.schedule_item_id, ar.kind`,
    [String(loanId)]
  );

  const paidByItem = new Map();
  for (const row of allocRes.rows) {
    const key = row.schedule_item_id.toString();
    if (!paidByItem.has(key)) {
      paidByItem.set(key, { penalty: 0n, overdue_interest: 0n, interest: 0n, principal: 0n });
    }
    paidByItem.get(key)[row.component] = BigInt(row.total_paise);
  }

  const accruedByItem = new Map();
  for (const row of accrualRes.rows) {
    const key = row.schedule_item_id.toString();
    if (!accruedByItem.has(key)) {
      accruedByItem.set(key, { penalty: 0n, interest: 0n });
    }
    accruedByItem.get(key)[row.kind] = BigInt(row.total_paise);
  }

  let totalOutstandingPaise = 0n;
  const scheduleItems = itemRes.rows.map((item) => {
    const key = item.id.toString();
    const paid = paidByItem.get(key) || {
      penalty: 0n,
      overdue_interest: 0n,
      interest: 0n,
      principal: 0n,
    };
    const accrued = accruedByItem.get(key) || { penalty: 0n, interest: 0n };

    const penaltyUnpaid = accrued.penalty - paid.penalty;
    const overdueInterestUnpaid = accrued.interest - paid.overdue_interest;
    const interestUnpaid = item.interest_due_paise - paid.interest;
    const principalUnpaid = item.principal_due_paise - paid.principal;

    totalOutstandingPaise +=
      penaltyUnpaid + overdueInterestUnpaid + interestUnpaid + principalUnpaid;

    return {
      id: item.id,
      instalment_no: item.instalment_no,
      due_date: item.due_date,
      principal_due_paise: item.principal_due_paise,
      interest_due_paise: item.interest_due_paise,
      penalty_accrued_paise: accrued.penalty,
      overdue_interest_accrued_paise: accrued.interest,
      penalty_paid_paise: paid.penalty,
      overdue_interest_paid_paise: paid.overdue_interest,
      interest_paid_paise: paid.interest,
      principal_paid_paise: paid.principal,
      penalty_unpaid_paise: penaltyUnpaid,
      overdue_interest_unpaid_paise: overdueInterestUnpaid,
      interest_unpaid_paise: interestUnpaid,
      principal_unpaid_paise: principalUnpaid,
    };
  });

  return { scheduleItems, totalOutstandingPaise };
}

function computeAllocation(scheduleItems, amountPaise) {
  const totalOutstanding = scheduleItems.reduce(
    (sum, it) =>
      sum +
      it.penalty_unpaid_paise +
      it.overdue_interest_unpaid_paise +
      it.interest_unpaid_paise +
      it.principal_unpaid_paise,
    0n
  );

  if (amountPaise > totalOutstanding) {
    throw new UnprocessableError(
      `Repayment amount (${amountPaise}) exceeds total outstanding (${totalOutstanding})`,
      'overpayment'
    );
  }

  // Order oldest due instalment first; inside each: penalty -> overdue_interest -> interest -> principal (A1).
  const ordered = [...scheduleItems].sort((a, b) => {
    if (a.due_date < b.due_date) return -1;
    if (a.due_date > b.due_date) return 1;
    return a.instalment_no - b.instalment_no;
  });

  let remaining = amountPaise;
  const allocations = [];
  const totals = {
    penalty_paise: 0n,
    overdue_interest_paise: 0n,
    interest_paise: 0n,
    principal_paise: 0n,
  };

  const componentSteps = [
    ['penalty', 'penalty_unpaid_paise', 'penalty_paise'],
    ['overdue_interest', 'overdue_interest_unpaid_paise', 'overdue_interest_paise'],
    ['interest', 'interest_unpaid_paise', 'interest_paise'],
    ['principal', 'principal_unpaid_paise', 'principal_paise'],
  ];

  for (const item of ordered) {
    if (remaining === 0n) break;
    for (const [component, unpaidKey, totalKey] of componentSteps) {
      if (remaining === 0n) break;
      const due = item[unpaidKey];
      if (due <= 0n) continue;
      const take = remaining < due ? remaining : due;
      remaining -= take;
      totals[totalKey] += take;
      allocations.push({
        schedule_item_id: item.id,
        instalment_no: item.instalment_no,
        component,
        amount_paise: take,
      });
    }
  }

  return { allocations, totals };
}

module.exports = {
  loadLoanObligations,
  computeAllocation,
};
