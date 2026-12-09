const express = require('express');
const { toJsonSafe } = require('../db');
const { login } = require('../middleware/auth');

const router = express.Router();

router.post('/login', async (req, res, next) => {
  try {
    const { username, password } = req.body || {};
    const result = await login({ username, password });
    res.status(200).json(toJsonSafe(result));
  } catch (err) {
    next(err);
  }
});

module.exports = router;
