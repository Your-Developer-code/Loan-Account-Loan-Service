const express = require('express');
const { toJsonSafe } = require('../db');
const { authenticate, requireRole } = require('../middleware/auth');
const { createLoan, disburseLoan, getLoanWithSchedule } = require('../loans');
const { postRepayment } = require('../repayments');
const { getLoanLedger } = require('../ledger');

const router = express.Router();

router.post('/', authenticate, requireRole('loan_officer', 'manager'), async (req, res, next) => {
  try {
    const { borrower_id, product_id, principal, term_periods, first_due_date } = req.body || {};
    const result = await createLoan({
      borrowerId: borrower_id,
      productId: product_id,
      principalStr: principal,
      termPeriods: term_periods,
      firstDueDate: first_due_date,
      userId: req.user.id,
    });
    res.status(201).json(toJsonSafe(result));
  } catch (err) {
    next(err);
  }
});

router.get(
  '/:id',
  authenticate,
  requireRole('loan_officer', 'manager', 'auditor'),
  async (req, res, next) => {
    try {
      const result = await getLoanWithSchedule(req.params.id);
      res.status(200).json(toJsonSafe(result));
    } catch (err) {
      next(err);
    }
  }
);

router.post('/:id/disburse', authenticate, requireRole('manager'), async (req, res, next) => {
  try {
    const { disbursed_on } = req.body || {};
    const result = await disburseLoan({
      loanId: req.params.id,
      disbursedOn: disbursed_on,
      userId: req.user.id,
    });
    res.status(200).json(toJsonSafe(result));
  } catch (err) {
    next(err);
  }
});

router.get(
  '/:id/schedule',
  authenticate,
  requireRole('loan_officer', 'manager', 'auditor'),
  async (req, res, next) => {
    try {
      const result = await getLoanWithSchedule(req.params.id);
      res.status(200).json(
        toJsonSafe({
          loan_id: result.loan.id,
          status: result.loan.status,
          outstanding_paise: result.outstanding_paise,
          schedule_items: result.schedule_items,
        })
      );
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  '/:id/repayments',
  authenticate,
  requireRole('loan_officer', 'manager'),
  async (req, res, next) => {
    try {
      const idempotencyKey = req.get('Idempotency-Key');
      const { amount, paid_at } = req.body || {};
      const result = await postRepayment({
        loanId: req.params.id,
        idempotencyKey,
        amountStr: amount,
        paidAt: paid_at,
        userId: req.user.id,
      });
      if (result.idempotentReplay) {
        res.set('Idempotent-Replay', 'true');
      }
      res.status(result.status).json(toJsonSafe(result.body));
    } catch (err) {
      next(err);
    }
  }
);

router.get(
  '/:id/ledger',
  authenticate,
  requireRole('loan_officer', 'manager', 'auditor'),
  async (req, res, next) => {
    try {
      const result = await getLoanLedger(req.params.id);
      res.status(200).json(toJsonSafe(result));
    } catch (err) {
      next(err);
    }
  }
);

module.exports = router;
