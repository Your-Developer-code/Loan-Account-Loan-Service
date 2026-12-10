const express = require('express');
const { toJsonSafe } = require('../db');
const { authenticate, requireRole } = require('../middleware/auth');
const { createBorrower, getBorrower } = require('../loans');

const router = express.Router();

router.post('/', authenticate, requireRole('loan_officer', 'manager'), async (req, res, next) => {
  try {
    const { name, phone, village, group_id } = req.body || {};
    const borrower = await createBorrower({
      name,
      phone,
      village,
      groupId: group_id ?? null,
      userId: req.user.id,
    });
    res.status(201).json(toJsonSafe(borrower));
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
      const borrower = await getBorrower(req.params.id);
      res.status(200).json(toJsonSafe(borrower));
    } catch (err) {
      next(err);
    }
  }
);

module.exports = router;
