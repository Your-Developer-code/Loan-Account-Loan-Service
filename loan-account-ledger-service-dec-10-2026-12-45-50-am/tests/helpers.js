const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const request = require('supertest');
const { pool } = require('../src/db');
const { createBorrower, createProduct, createLoan, disburseLoan } = require('../src/loans');

function uid() {
  return crypto.randomBytes(6).toString('hex');
}

async function ensureTestUser(role, prefix = 'usr') {
  const username = `${prefix}_${role}_${uid()}`;
  const password = `pw_${uid()}`;
  const hash = await bcrypt.hash(password, 6);
  const res = await pool.query(
    `INSERT INTO users (username, password_hash, role)
     VALUES ($1, $2, $3)
     RETURNING id, username, role`,
    [username, hash, role]
  );
  return { ...res.rows[0], password };
}

async function loginAs(app, username, password) {
  const res = await request(app).post('/auth/login').send({ username, password });
  if (res.status !== 200) {
    throw new Error(`Login failed for ${username}: ${res.status} ${JSON.stringify(res.body)}`);
  }
  return res.body.token;
}

async function createDisbursedLoanFixture({
  principalStr = '12000.00',
  annualRateBps = 2400,
  penaltyDailyBps = 10,
  interestType = 'flat',
  frequency = 'monthly',
  termPeriods = 6,
  firstDueDate = '2026-02-01',
  disbursedOn = '2026-01-01',
  officerId = null,
  managerId = null,
} = {}) {
  const product = await createProduct({
    name: `prod_${interestType}_${frequency}_${uid()}`,
    interestType,
    frequency,
    annualRateBps,
    penaltyDailyBps,
    userId: managerId,
  });

  const borrower = await createBorrower({
    name: `Borrower ${uid()}`,
    phone: `999${Math.floor(1000000 + Math.random() * 8999999)}`,
    village: 'TestVillage',
    groupId: frequency === 'weekly' ? `GRP-${uid()}` : null,
    userId: officerId,
  });

  const created = await createLoan({
    borrowerId: borrower.id,
    productId: product.id,
    principalStr,
    termPeriods,
    firstDueDate,
    userId: officerId,
  });

  const disbursed = await disburseLoan({
    loanId: created.loan.id,
    disbursedOn,
    userId: managerId,
  });

  return {
    product,
    borrower,
    loan: disbursed.loan,
    disbursementTxId: disbursed.transaction_id,
    schedule_items: created.schedule_items,
  };
}

module.exports = {
  uid,
  ensureTestUser,
  loginAs,
  createDisbursedLoanFixture,
};
