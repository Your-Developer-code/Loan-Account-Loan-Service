process.env.NODE_ENV = 'test';

const request = require('supertest');
const app = require('../src/app');
const { pool } = require('../src/db');
const { migrate } = require('../scripts/migrate');
const { ensureTestUser, loginAs, createDisbursedLoanFixture, uid } = require('./helpers');

describe('Loans, schedules, repayments, allocation, and ledger balance', () => {
  let officer;
  let manager;
  let officerToken;
  let managerToken;

  beforeAll(async () => {
    await migrate();
    officer = await ensureTestUser('loan_officer', 'lr');
    manager = await ensureTestUser('manager', 'lr');
    officerToken = await loginAs(app, officer.username, officer.password);
    managerToken = await loginAs(app, manager.username, manager.password);
  });

  afterAll(async () => {
    await pool.end();
  });

  test('creates borrower, flat and reducing loans, and returns schedule with paise strings', async () => {
    const pFlat = await request(app)
      .post('/products')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        name: `flat_p_${uid()}`,
        interest_type: 'flat',
        frequency: 'monthly',
        annual_rate_bps: 2400,
        penalty_daily_bps: 5,
      });
    const pRed = await request(app)
      .post('/products')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        name: `red_p_${uid()}`,
        interest_type: 'reducing',
        frequency: 'monthly',
        annual_rate_bps: 2400,
        penalty_daily_bps: 5,
      });
    const b = await request(app)
      .post('/borrowers')
      .set('Authorization', `Bearer ${officerToken}`)
      .send({ name: `B_${uid()}`, phone: '9000033333', village: 'Kalyanpur' });

    const flatLoan = await request(app)
      .post('/loans')
      .set('Authorization', `Bearer ${officerToken}`)
      .send({
        borrower_id: b.body.id,
        product_id: pFlat.body.id,
        principal: '12000.00',
        term_periods: 6,
        first_due_date: '2026-02-01',
      });
    expect(flatLoan.status).toBe(201);
    expect(flatLoan.body.loan.principal_paise).toBe('1200000');
    expect(flatLoan.body.schedule_items).toHaveLength(6);
    expect(flatLoan.body.schedule_items[0].principal_due_paise).toBe('200000');
    expect(flatLoan.body.schedule_items[0].interest_due_paise).toBe('24000');

    const redLoan = await request(app)
      .post('/loans')
      .set('Authorization', `Bearer ${officerToken}`)
      .send({
        borrower_id: b.body.id,
        product_id: pRed.body.id,
        principal: '12000.00',
        term_periods: 6,
        first_due_date: '2026-02-01',
      });
    expect(redLoan.status).toBe(201);
    expect(redLoan.body.schedule_items[0].interest_due_paise).toBe('24000');
  });

  test('disburse posts balanced Dr LOAN_RECEIVABLE / Cr CASH and blocks double-disburse (422)', async () => {
    const p = await request(app)
      .post('/products')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        name: `disb_p_${uid()}`,
        interest_type: 'flat',
        frequency: 'monthly',
        annual_rate_bps: 2400,
        penalty_daily_bps: 5,
      });
    const b = await request(app)
      .post('/borrowers')
      .set('Authorization', `Bearer ${officerToken}`)
      .send({ name: `DisbB_${uid()}`, phone: '9000044444', village: 'Rampur' });
    const l = await request(app)
      .post('/loans')
      .set('Authorization', `Bearer ${officerToken}`)
      .send({
        borrower_id: b.body.id,
        product_id: p.body.id,
        principal: '10000.00',
        term_periods: 4,
        first_due_date: '2026-02-01',
      });

    // Undisbursed repayment fails with 422.
    const prePay = await request(app)
      .post(`/loans/${l.body.loan.id}/repayments`)
      .set('Authorization', `Bearer ${officerToken}`)
      .set('Idempotency-Key', `pre-${uid()}`)
      .send({ amount: '100.00', paid_at: '2026-01-15T10:00:00.000Z' });
    expect(prePay.status).toBe(422);
    expect(prePay.body.reason).toBe('undisbursed_loan');

    const d1 = await request(app)
      .post(`/loans/${l.body.loan.id}/disburse`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ disbursed_on: '2026-01-10' });
    expect(d1.status).toBe(200);
    expect(d1.body.loan.status).toBe('disbursed');

    const d2 = await request(app)
      .post(`/loans/${l.body.loan.id}/disburse`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ disbursed_on: '2026-01-11' });
    expect(d2.status).toBe(422);

    const ledger = await request(app)
      .get(`/loans/${l.body.loan.id}/ledger`)
      .set('Authorization', `Bearer ${officerToken}`);
    expect(ledger.status).toBe(200);
    expect(ledger.body.balances.LOAN_RECEIVABLE).toBe('1000000');
    expect(ledger.body.balances.CASH).toBe('-1000000');
  });

  test('rejects invalid/future paid_at (422) and overpayment (422)', async () => {
    const fx = await createDisbursedLoanFixture({
      principalStr: '2000.00',
      annualRateBps: 0,
      termPeriods: 2,
      firstDueDate: '2026-02-01',
      disbursedOn: '2026-01-10',
      officerId: officer.id,
      managerId: manager.id,
    });

    const beforeDisb = await request(app)
      .post(`/loans/${fx.loan.id}/repayments`)
      .set('Authorization', `Bearer ${officerToken}`)
      .set('Idempotency-Key', `bd-${uid()}`)
      .send({ amount: '500.00', paid_at: '2026-01-09T12:00:00.000Z' });
    expect(beforeDisb.status).toBe(422);
    expect(beforeDisb.body.reason).toBe('invalid_paid_at');

    const futurePay = await request(app)
      .post(`/loans/${fx.loan.id}/repayments`)
      .set('Authorization', `Bearer ${officerToken}`)
      .set('Idempotency-Key', `fut-${uid()}`)
      .send({ amount: '500.00', paid_at: '2099-01-01T00:00:00.000Z' });
    expect(futurePay.status).toBe(422);
    expect(futurePay.body.reason).toBe('invalid_paid_at');

    const overPay = await request(app)
      .post(`/loans/${fx.loan.id}/repayments`)
      .set('Authorization', `Bearer ${officerToken}`)
      .set('Idempotency-Key', `over-${uid()}`)
      .send({ amount: '2000.01', paid_at: '2026-02-01T10:00:00.000Z' });
    expect(overPay.status).toBe(422);
    expect(overPay.body.reason).toBe('overpayment');
  });

  test('allocates oldest due instalment first (interest -> principal), handles out-of-order, and closes loan on full payoff', async () => {
    // 12000 principal, 2400 bps flat, 6 monthly -> each instalment: 240.00 interest + 2000.00 principal = 2240.00
    const fx = await createDisbursedLoanFixture({
      principalStr: '12000.00',
      annualRateBps: 2400,
      termPeriods: 6,
      interestType: 'flat',
      frequency: 'monthly',
      firstDueDate: '2026-02-01',
      disbursedOn: '2026-01-01',
      officerId: officer.id,
      managerId: manager.id,
    });

    // Partial payment of 500.00 -> 240.00 interest + 260.00 principal on instalment 1
    const r1 = await request(app)
      .post(`/loans/${fx.loan.id}/repayments`)
      .set('Authorization', `Bearer ${officerToken}`)
      .set('Idempotency-Key', `ord1-${uid()}`)
      .send({ amount: '500.00', paid_at: '2026-02-05T10:00:00.000Z' });
    expect(r1.status).toBe(201);
    expect(r1.body.out_of_order).toBe(false);
    expect(r1.body.totals.interest_paise).toBe('24000');
    expect(r1.body.totals.principal_paise).toBe('26000');

    // Out-of-order payment with earlier paid_at -> posts anyway and flags out_of_order: true
    const r2 = await request(app)
      .post(`/loans/${fx.loan.id}/repayments`)
      .set('Authorization', `Bearer ${officerToken}`)
      .set('Idempotency-Key', `ooo-${uid()}`)
      .send({ amount: '1740.00', paid_at: '2026-02-01T09:00:00.000Z' });
    expect(r2.status).toBe(201);
    expect(r2.body.out_of_order).toBe(true);
    expect(r2.body.value_date).toBe('2026-02-01');
    expect(r2.body.totals.principal_paise).toBe('174000');

    // Pay off remaining 5 instalments (5 * 2240.00 = 11200.00)
    const r3 = await request(app)
      .post(`/loans/${fx.loan.id}/repayments`)
      .set('Authorization', `Bearer ${officerToken}`)
      .set('Idempotency-Key', `close-${uid()}`)
      .send({ amount: '11200.00', paid_at: '2026-03-01T10:00:00.000Z' });
    expect(r3.status).toBe(201);
    expect(r3.body.loan_status).toBe('closed');
    expect(r3.body.remaining_outstanding_paise).toBe('0');

    // Subsequent payment on closed loan fails with 422
    const r4 = await request(app)
      .post(`/loans/${fx.loan.id}/repayments`)
      .set('Authorization', `Bearer ${officerToken}`)
      .set('Idempotency-Key', `after-close-${uid()}`)
      .send({ amount: '10.00', paid_at: '2026-03-02T10:00:00.000Z' });
    expect(r4.status).toBe(422);
    expect(r4.body.reason).toBe('closed_loan');

    const ledger = await request(app)
      .get(`/loans/${fx.loan.id}/ledger`)
      .set('Authorization', `Bearer ${officerToken}`);
    expect(ledger.body.balances.LOAN_RECEIVABLE).toBe('0');
    expect(ledger.body.balances.INTEREST_INCOME).toBe('144000');

    const tb = await request(app)
      .get('/ledger/trial-balance')
      .set('Authorization', `Bearer ${officerToken}`);
    expect(tb.body.balanced).toBe(true);
  });
});
