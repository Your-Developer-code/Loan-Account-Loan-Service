process.env.NODE_ENV = 'test';

const request = require('supertest');
const app = require('../src/app');
const { pool } = require('../src/db');
const { migrate } = require('../scripts/migrate');
const { ensureTestUser, loginAs, createDisbursedLoanFixture, uid } = require('./helpers');

describe('Idempotency and concurrency safety', () => {
  let officer;
  let manager;
  let officerToken;

  beforeAll(async () => {
    await migrate();
    officer = await ensureTestUser('loan_officer', 'conc');
    manager = await ensureTestUser('manager', 'conc');
    officerToken = await loginAs(app, officer.username, officer.password);
  });

  afterAll(async () => {
    delete process.env.DISABLE_LOAN_LOCK;
    delete process.env.REPAYMENT_TEST_DELAY_MS;
    await pool.end();
  });

  test('duplicate Idempotency-Key with same body posts once and returns original 201 body', async () => {
    const fx = await createDisbursedLoanFixture({
      principalStr: '1000.00',
      annualRateBps: 0,
      termPeriods: 2,
      firstDueDate: '2026-02-01',
      disbursedOn: '2026-01-01',
      officerId: officer.id,
      managerId: manager.id,
    });

    const key = `idem-same-${uid()}`;
    const payload = { amount: '250.00', paid_at: '2026-02-01T10:00:00.000Z' };

    const res1 = await request(app)
      .post(`/loans/${fx.loan.id}/repayments`)
      .set('Authorization', `Bearer ${officerToken}`)
      .set('Idempotency-Key', key)
      .send(payload);
    expect(res1.status).toBe(201);
    expect(res1.headers['idempotent-replay']).toBeUndefined();

    const res2 = await request(app)
      .post(`/loans/${fx.loan.id}/repayments`)
      .set('Authorization', `Bearer ${officerToken}`)
      .set('Idempotency-Key', key)
      .send(payload);
    expect(res2.status).toBe(201);
    expect(res2.headers['idempotent-replay']).toBe('true');
    expect(res2.body).toEqual(res1.body);

    const txCount = await pool.query(
      "SELECT COUNT(*)::INT AS cnt FROM transactions WHERE loan_id = $1 AND type = 'repayment'",
      [fx.loan.id.toString()]
    );
    expect(txCount.rows[0].cnt).toBe(1);
  });

  test('reused Idempotency-Key with different body returns 409 Conflict', async () => {
    const fx = await createDisbursedLoanFixture({
      principalStr: '1000.00',
      annualRateBps: 0,
      termPeriods: 2,
      firstDueDate: '2026-02-01',
      disbursedOn: '2026-01-01',
      officerId: officer.id,
      managerId: manager.id,
    });

    const key = `idem-diff-${uid()}`;
    const res1 = await request(app)
      .post(`/loans/${fx.loan.id}/repayments`)
      .set('Authorization', `Bearer ${officerToken}`)
      .set('Idempotency-Key', key)
      .send({ amount: '200.00', paid_at: '2026-02-01T10:00:00.000Z' });
    expect(res1.status).toBe(201);

    const res2 = await request(app)
      .post(`/loans/${fx.loan.id}/repayments`)
      .set('Authorization', `Bearer ${officerToken}`)
      .set('Idempotency-Key', key)
      .send({ amount: '300.00', paid_at: '2026-02-01T10:00:00.000Z' });
    expect(res2.status).toBe(409);
    expect(res2.body.reason).toBe('idempotency_conflict');
  });

  test('20 parallel distinct-key repayments on one loan leave exact final balance', async () => {
    const fx = await createDisbursedLoanFixture({
      principalStr: '5000.00',
      annualRateBps: 0,
      termPeriods: 5,
      firstDueDate: '2026-02-01',
      disbursedOn: '2026-01-01',
      officerId: officer.id,
      managerId: manager.id,
    });

    // 20 concurrent payments of 150.00 = 3000.00 total -> exact remaining 2000.00 (200000 paise)
    const calls = Array.from({ length: 20 }, (_, idx) =>
      request(app)
        .post(`/loans/${fx.loan.id}/repayments`)
        .set('Authorization', `Bearer ${officerToken}`)
        .set('Idempotency-Key', `par-distinct-${uid()}-${idx}`)
        .send({ amount: '150.00', paid_at: '2026-02-01T11:00:00.000Z' })
    );

    const responses = await Promise.all(calls);
    for (const r of responses) {
      expect(r.status).toBe(201);
    }

    const sched = await request(app)
      .get(`/loans/${fx.loan.id}/schedule`)
      .set('Authorization', `Bearer ${officerToken}`);
    expect(sched.body.outstanding_paise).toBe('200000');

    const ledger = await request(app)
      .get(`/loans/${fx.loan.id}/ledger`)
      .set('Authorization', `Bearer ${officerToken}`);
    expect(ledger.body.balances.LOAN_RECEIVABLE).toBe('200000');

    const allocSum = await pool.query(
      'SELECT COALESCE(SUM(amount_paise), 0)::TEXT AS total FROM repayment_allocations WHERE loan_id = $1',
      [fx.loan.id.toString()]
    );
    expect(allocSum.rows[0].total).toBe('300000');
  });

  test('20 parallel same-key repayments on one loan result in exactly one posting', async () => {
    const fx = await createDisbursedLoanFixture({
      principalStr: '3000.00',
      annualRateBps: 0,
      termPeriods: 3,
      firstDueDate: '2026-02-01',
      disbursedOn: '2026-01-01',
      officerId: officer.id,
      managerId: manager.id,
    });

    const sharedKey = `par-same-${uid()}`;
    const calls = Array.from({ length: 20 }, () =>
      request(app)
        .post(`/loans/${fx.loan.id}/repayments`)
        .set('Authorization', `Bearer ${officerToken}`)
        .set('Idempotency-Key', sharedKey)
        .send({ amount: '500.00', paid_at: '2026-02-01T12:00:00.000Z' })
    );

    const responses = await Promise.all(calls);
    for (const r of responses) {
      expect(r.status).toBe(201);
    }
    const replays = responses.filter((r) => r.headers['idempotent-replay'] === 'true');
    expect(replays).toHaveLength(19);

    const txCount = await pool.query(
      "SELECT COUNT(*)::INT AS cnt FROM transactions WHERE loan_id = $1 AND type = 'repayment'",
      [fx.loan.id.toString()]
    );
    expect(txCount.rows[0].cnt).toBe(1);

    const sched = await request(app)
      .get(`/loans/${fx.loan.id}/schedule`)
      .set('Authorization', `Bearer ${officerToken}`);
    expect(sched.body.outstanding_paise).toBe('250000');
  });

  test('DISABLE_LOAN_LOCK=1 removes FOR UPDATE and causes concurrent over-allocation corruption', async () => {
    const fx = await createDisbursedLoanFixture({
      principalStr: '1000.00',
      annualRateBps: 0,
      termPeriods: 2,
      firstDueDate: '2026-02-01',
      disbursedOn: '2026-01-01',
      officerId: officer.id,
      managerId: manager.id,
    });

    process.env.DISABLE_LOAN_LOCK = '1';
    process.env.REPAYMENT_TEST_DELAY_MS = '150';

    try {
      // Total balance is 1000.00; firing 20 x 100.00 without FOR UPDATE lets more than 10 pass concurrently.
      const calls = Array.from({ length: 20 }, (_, idx) =>
        request(app)
          .post(`/loans/${fx.loan.id}/repayments`)
          .set('Authorization', `Bearer ${officerToken}`)
          .set('Idempotency-Key', `nolock-${uid()}-${idx}`)
          .send({ amount: '100.00', paid_at: '2026-02-01T13:00:00.000Z' })
      );

      const responses = await Promise.all(calls);
      const successes = responses.filter((r) => r.status === 201);
      expect(successes.length).toBeGreaterThan(10);

      const allocSum = await pool.query(
        'SELECT COALESCE(SUM(amount_paise), 0)::TEXT AS total FROM repayment_allocations WHERE loan_id = $1',
        [fx.loan.id.toString()]
      );
      expect(BigInt(allocSum.rows[0].total) > 100000n).toBe(true);
    } finally {
      delete process.env.DISABLE_LOAN_LOCK;
      delete process.env.REPAYMENT_TEST_DELAY_MS;
    }
  });
});
