require('dotenv').config();
const app = require('./app');
const { pool } = require('./db');
const { startAccrualCron } = require('./accrual');

const PORT = Number(process.env.PORT) || 3000;

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`Loan Account & Ledger Service listening on port ${PORT}`);
});

const cronTask = process.env.DISABLE_CRON === '1' ? null : startAccrualCron();

async function shutdown(signal) {
  console.log(`Received ${signal}, shutting down...`);
  if (cronTask && typeof cronTask.stop === 'function') {
    cronTask.stop();
  }
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
