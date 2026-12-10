process.env.NODE_ENV = 'test';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pool } = require('../src/db');
const { migrate } = require('../scripts/migrate');
const { runAccrual } = require('../src/accrual');
const { postRepayment } = require('../src/repayments');
const { getLoanLedger } = require('../src/ledger');
const { generateSyntheticEvents } = require('../scripts/seed');
const { runReplay, reconcileLoans } = require('../scripts/replay');
const { ensureTestUser, createDisbursedLoanFixture, uid } = require('./helpers');

describe('Accrual job and replay verification', () => {
  let officer;
  let manager;

  beforeAll(async () => {
    await migrate();
    officer = await ensureTestUser('loan_officer', 'acc');
    manager = await ensureTestUser('manager', 'acc');
  });

  afterAll(async () => {
    await pool.end();
  });

  test('runAccrual posts overdue penalty and interest idempotently, and subsequent repayment settles accrued charges first', async () => {
    // Loan disbursed 2026-01-01, first due 2026-02-01, principal 10000.00, 3650 bps (0.1%/day), penalty 100 bps/day (1%)
    const fx = await createDisbursedLoanFixture({
      principalStr: '10000.00',
      annualRateBps: 3650,
      penaltyDailyBps: 100,
      interestType: 'flat',
      frequency: 'monthly',
      termPeriods: 2,
      firstDueDate: '2026-02-01',
      disbursedOn: '2026-01-01',
      officerId: officer.id,
      managerId: manager.id,
    });

    const asOfDate = '2026-02-05';
    await runAccrual({ asOfDate, userId: manager.id });

    // Re-running on same date must be a no-op for this loan.
    const runsBefore = await pool.query(
      `SELECT ar.kind, ar.amount_paise
       FROM accrual_runs ar
       JOIN schedule_items si ON si.id = ar.schedule_item_id
       WHERE si.loan_id = $1 AND ar.as_of_date = $2`,
      [fx.loan.id.toString(), asOfDate]
    );
    expect(runsBefore.rows).toHaveLength(2);

    await runAccrual({ asOfDate, userId: manager.id });
    const runsAfter = await pool.query(
      `SELECT ar.kind, ar.amount_paise
       FROM accrual_runs ar
       JOIN schedule_items si ON si.id = ar.schedule_item_id
       WHERE si.loan_id = $1 AND ar.as_of_date = $2`,
      [fx.loan.id.toString(), asOfDate]
    );
    expect(runsAfter.rows).toHaveLength(2);

    const penaltyAccrued = runsAfter.rows.find((r) => r.kind === 'penalty').amount_paise;
    const overdueIntAccrued = runsAfter.rows.find((r) => r.kind === 'interest').amount_paise;
    expect(penaltyAccrued > 0n).toBe(true);
    expect(overdueIntAccrued > 0n).toBe(true);

    // Pay exact accrued penalty + overdue interest + 10000 paise scheduled interest.
    const payPaise = penaltyAccrued + overdueIntAccrued + 10000n;
    const payRupees = `${(payPaise / 100n).toString()}.${(payPaise % 100n)
      .toString()
      .padStart(2, '0')}`;

    const rep = await postRepayment({
      loanId: fx.loan.id,
      idempotencyKey: `acc-pay-${uid()}`,
      amountStr: payRupees,
      paidAt: '2026-02-05T14:00:00.000Z',
      userId: officer.id,
    });
    expect(rep.status).toBe(201);
    expect(rep.body.totals.penalty_paise).toBe(penaltyAccrued.toString());
    expect(rep.body.totals.overdue_interest_paise).toBe(overdueIntAccrued.toString());
    expect(rep.body.totals.interest_paise).toBe('10000');

    // A3 reconciliation: LOAN_RECEIVABLE balance equals principal because accrued charges were paid back.
    const ledger = await getLoanLedger(fx.loan.id);
    expect(ledger.balances.LOAN_RECEIVABLE).toBe(1000000n);
    expect(ledger.balances.PENALTY_INCOME).toBe(penaltyAccrued);
    expect(ledger.balances.INTEREST_INCOME).toBe(overdueIntAccrued + 10000n);

    const rec = await reconcileLoans();
    expect(rec.loans_mismatched).toBe(0);
  });

  test('mini replay verifies duplicate skip, out-of-order count, rejection counts, and trial balance', async () => {
    const fx1 = await createDisbursedLoanFixture({
      principalStr: '6000.00',
      annualRateBps: 1200,
      penaltyDailyBps: 5,
      interestType: 'reducing',
      frequency: 'monthly',
      termPeriods: 6,
      firstDueDate: '2026-02-01',
      disbursedOn: '2026-01-01',
      officerId: officer.id,
      managerId: manager.id,
    });
    const fx2 = await createDisbursedLoanFixture({
      principalStr: '4000.00',
      annualRateBps: 1200,
      penaltyDailyBps: 5,
      interestType: 'flat',
      frequency: 'monthly',
      termPeriods: 4,
      firstDueDate: '2026-02-01',
      disbursedOn: '2026-01-01',
      officerId: officer.id,
      managerId: manager.id,
    });

    const events = generateSyntheticEvents({
      disbursedLoans: [
        { ...fx1.loan, schedule: fx1.schedule_items },
        { ...fx2.loan, schedule: fx2.schedule_items },
      ],
      undisbursedLoanIds: [],
      totalEvents: 40,
      seed: 12345,
    });

    // Inject explicit duplicate and out-of-order events in mini batch to guarantee non-zero assertions.
    const kDup = `mini-dup-${uid()}`;
    events.push(
      {
        event_id: kDup,
        loan_id: fx2.loan.id.toString(),
        amount: '100.00',
        paid_at: '2026-03-01T10:00:00.000Z',
      },
      {
        event_id: kDup,
        loan_id: fx2.loan.id.toString(),
        amount: '100.00',
        paid_at: '2026-03-01T10:00:00.000Z',
      },
      {
        event_id: `mini-ooo-${uid()}`,
        loan_id: fx2.loan.id.toString(),
        amount: '50.00',
        paid_at: '2026-01-05T10:00:00.000Z',
      }
    );

    const tmpFile = path.join(os.tmpdir(), `mini_events_${uid()}.json`);
    fs.writeFileSync(tmpFile, JSON.stringify(events));

    try {
      const report = await runReplay({
        eventsPath: tmpFile,
        runAccrualFirst: false,
      });

      expect(report.total_events).toBe(events.length);
      expect(report.unique_posted).toBeGreaterThan(0);
      expect(report.duplicates_skipped).toBeGreaterThan(0);
      expect(report.out_of_order_handled).toBeGreaterThan(0);
      expect(report.rejected_total).toBeGreaterThan(0);
      expect(report.ledger_balanced).toBe('YES');
      expect(report.per_loan_check.loans_mismatched).toBe(0);
    } finally {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    }
  });
});
