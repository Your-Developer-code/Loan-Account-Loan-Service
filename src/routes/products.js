const express = require('express');
const { toJsonSafe } = require('../db');
const { authenticate, requireRole } = require('../middleware/auth');
const { listProducts, createProduct } = require('../loans');

const router = express.Router();

router.get(
  '/',
  authenticate,
  requireRole('loan_officer', 'manager', 'auditor'),
  async (_req, res, next) => {
    try {
      const products = await listProducts();
      res.status(200).json(toJsonSafe({ items: products }));
    } catch (err) {
      next(err);
    }
  }
);

router.post('/', authenticate, requireRole('manager'), async (req, res, next) => {
  try {
    const { name, interest_type, frequency, annual_rate_bps, penalty_daily_bps } = req.body || {};
    const product = await createProduct({
      name,
      interestType: interest_type,
      frequency,
      annualRateBps: annual_rate_bps,
      penaltyDailyBps: penalty_daily_bps,
      userId: req.user.id,
    });
    res.status(201).json(toJsonSafe(product));
  } catch (err) {
    next(err);
  }
});

module.exports = router;
