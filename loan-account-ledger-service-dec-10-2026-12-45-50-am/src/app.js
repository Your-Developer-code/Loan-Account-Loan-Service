const path = require('path');
const express = require('express');
const { toJsonSafe } = require('./db');
const { AppError, ValidationError } = require('./errors');
const authRoutes = require('./routes/auth');
const borrowerRoutes = require('./routes/borrowers');
const productRoutes = require('./routes/products');
const loanRoutes = require('./routes/loans');
const auditRoutes = require('./routes/audit');

const app = express();

app.use(express.json({ limit: '1mb' }));

app.get('/health', (_req, res) => {
  res.status(200).json({ status: 'ok' });
});

app.get('/openapi.yaml', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'openapi.yaml'));
});

app.use('/auth', authRoutes);
app.use('/borrowers', borrowerRoutes);
app.use('/products', productRoutes);
app.use('/loans', loanRoutes);
app.use('/', auditRoutes);

app.use((_req, res) => {
  res.status(404).json({ error: 'Route not found', reason: 'not_found' });
});

app.use((err, _req, res, _next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ error: 'Malformed JSON body', reason: 'invalid_json' });
  }
  if (err instanceof ValidationError || err instanceof AppError) {
    return res.status(err.status).json(
      toJsonSafe({
        error: err.message,
        reason: err.reason || 'validation_error',
      })
    );
  }
  console.error('Unhandled error:', err);
  return res.status(500).json({ error: 'Internal server error', reason: 'internal_error' });
});

module.exports = app;
