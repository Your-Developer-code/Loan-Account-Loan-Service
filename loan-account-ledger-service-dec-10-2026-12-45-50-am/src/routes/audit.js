const express = require('express');
const { toJsonSafe } = require('../db');
const { authenticate, requireRole } = require('../middleware/auth');
const { listAuditLogs } = require('../audit');
const { getTrialBalance } = require('../ledger');
const { runAccrual } = require('../accrual');

const router = express.Router();

router.get('/audit-logs', authenticate, requireRole('auditor', 'manager'), async (req, res, next) => {
  try {
    const { entity, entity_id, user_id, limit, offset } = req.query;
    const result = await listAuditLogs({
      entity,
      entityId: entity_id,
      userId: user_id,
      limit,
      offset,
    });
    res.status(200).json(toJsonSafe(result));
  } catch (err) {
    next(err);
  }
});

router.get(
  '/ledger/trial-balance',
  authenticate,
  requireRole('loan_officer', 'manager', 'auditor'),
  async (_req, res, next) => {
    try {
      const result = await getTrialBalance();
      res.status(200).json(toJsonSafe(result));
    } catch (err) {
      next(err);
    }
  }
);

router.post('/jobs/accrual', authenticate, requireRole('manager'), async (req, res, next) => {
  try {
    const asOfDate =
      (req.body && req.body.as_of_date) || new Date().toISOString().slice(0, 10);
    const result = await runAccrual({ asOfDate, userId: req.user.id });
    res.status(200).json(toJsonSafe(result));
  } catch (err) {
    next(err);
  }
});

module.exports = router;
