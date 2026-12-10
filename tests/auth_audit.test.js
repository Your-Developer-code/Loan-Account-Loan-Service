process.env.NODE_ENV = 'test';

const request = require('supertest');
const app = require('../src/app');
const { pool } = require('../src/db');
const { migrate } = require('../scripts/migrate');
const { ensureTestUser, loginAs, uid } = require('./helpers');

describe('Authentication, RBAC, and Audit Log', () => {
  let officer;
  let manager;
  let auditor;
  let officerToken;
  let managerToken;
  let auditorToken;

  beforeAll(async () => {
    await migrate();
    officer = await ensureTestUser('loan_officer', 'auth');
    manager = await ensureTestUser('manager', 'auth');
    auditor = await ensureTestUser('auditor', 'auth');
    officerToken = await loginAs(app, officer.username, officer.password);
    managerToken = await loginAs(app, manager.username, manager.password);
    auditorToken = await loginAs(app, auditor.username, auditor.password);
  });

  afterAll(async () => {
    await pool.end();
  });

  test('login returns valid JWT and rejects bad credentials with 401', async () => {
    const ok = await request(app)
      .post('/auth/login')
      .send({ username: officer.username, password: officer.password });
    expect(ok.status).toBe(200);
    expect(typeof ok.body.token).toBe('string');
    expect(ok.body.user.role).toBe('loan_officer');

    const bad = await request(app)
      .post('/auth/login')
      .send({ username: officer.username, password: 'wrong-password' });
    expect(bad.status).toBe(401);
  });

  test('RBAC denies unauthenticated (401) and unauthorized roles (403)', async () => {
    const unauth = await request(app).get('/products');
    expect(unauth.status).toBe(401);

    const pRes = await request(app)
      .post('/products')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        name: `rbac_prod_${uid()}`,
        interest_type: 'flat',
        frequency: 'monthly',
        annual_rate_bps: 1200,
        penalty_daily_bps: 5,
      });
    expect(pRes.status).toBe(201);

    // Auditor cannot create borrowers.
    const audCreateB = await request(app)
      .post('/borrowers')
      .set('Authorization', `Bearer ${auditorToken}`)
      .send({ name: 'X', phone: '12345', village: 'V' });
    expect(audCreateB.status).toBe(403);

    // Officer cannot create products or disburse loans.
    const offCreateP = await request(app)
      .post('/products')
      .set('Authorization', `Bearer ${officerToken}`)
      .send({
        name: `denied_${uid()}`,
        interest_type: 'flat',
        frequency: 'monthly',
        annual_rate_bps: 1200,
        penalty_daily_bps: 5,
      });
    expect(offCreateP.status).toBe(403);

    const bRes = await request(app)
      .post('/borrowers')
      .set('Authorization', `Bearer ${officerToken}`)
      .send({ name: `B_${uid()}`, phone: '9000011111', village: 'Rampur' });
    expect(bRes.status).toBe(201);

    const lRes = await request(app)
      .post('/loans')
      .set('Authorization', `Bearer ${officerToken}`)
      .send({
        borrower_id: bRes.body.id,
        product_id: pRes.body.id,
        principal: '5000.00',
        term_periods: 5,
        first_due_date: '2026-02-01',
      });
    expect(lRes.status).toBe(201);

    const offDisburse = await request(app)
      .post(`/loans/${lRes.body.loan.id}/disburse`)
      .set('Authorization', `Bearer ${officerToken}`)
      .send({ disbursed_on: '2026-01-01' });
    expect(offDisburse.status).toBe(403);

    // Officer cannot read audit logs.
    const offAudit = await request(app)
      .get('/audit-logs')
      .set('Authorization', `Bearer ${officerToken}`);
    expect(offAudit.status).toBe(403);
  });

  test('auditor can read loans, schedules, ledgers, trial balance, and audit_log', async () => {
    const pRes = await request(app)
      .post('/products')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        name: `aud_prod_${uid()}`,
        interest_type: 'flat',
        frequency: 'monthly',
        annual_rate_bps: 1200,
        penalty_daily_bps: 5,
      });
    const bRes = await request(app)
      .post('/borrowers')
      .set('Authorization', `Bearer ${officerToken}`)
      .send({ name: `AudB_${uid()}`, phone: '9000022222', village: 'Sitapur' });
    const lRes = await request(app)
      .post('/loans')
      .set('Authorization', `Bearer ${officerToken}`)
      .send({
        borrower_id: bRes.body.id,
        product_id: pRes.body.id,
        principal: '6000.00',
        term_periods: 3,
        first_due_date: '2026-02-01',
      });
    const loanId = lRes.body.loan.id;

    const disbRes = await request(app)
      .post(`/loans/${loanId}/disburse`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ disbursed_on: '2026-01-05' });
    expect(disbRes.status).toBe(200);

    const getLoan = await request(app)
      .get(`/loans/${loanId}`)
      .set('Authorization', `Bearer ${auditorToken}`);
    expect(getLoan.status).toBe(200);

    const getSched = await request(app)
      .get(`/loans/${loanId}/schedule`)
      .set('Authorization', `Bearer ${auditorToken}`);
    expect(getSched.status).toBe(200);

    const getLedger = await request(app)
      .get(`/loans/${loanId}/ledger`)
      .set('Authorization', `Bearer ${auditorToken}`);
    expect(getLedger.status).toBe(200);

    const getTb = await request(app)
      .get('/ledger/trial-balance')
      .set('Authorization', `Bearer ${auditorToken}`);
    expect(getTb.status).toBe(200);
    expect(getTb.body.balanced).toBe(true);

    const getAudit = await request(app)
      .get(`/audit-logs?entity=loan&entity_id=${loanId}`)
      .set('Authorization', `Bearer ${auditorToken}`);
    expect(getAudit.status).toBe(200);
    const actions = getAudit.body.items.map((a) => a.action);
    expect(actions).toContain('LOAN_CREATED');
    expect(actions).toContain('LOAN_DISBURSED');

    const latestId = getAudit.body.items[0].id;
    await expect(
      pool.query("UPDATE audit_log SET action = 'TAMPERED' WHERE id = $1", [latestId])
    ).rejects.toThrow(/append-only/i);
    await expect(
      pool.query('DELETE FROM audit_log WHERE id = $1', [latestId])
    ).rejects.toThrow(/append-only/i);
  });
});
