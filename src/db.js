require('dotenv').config();
const { Pool, types } = require('pg');

// Keep DATE (OID 1082) as 'YYYY-MM-DD' string to avoid local timezone shifts.
types.setTypeParser(1082, (v) => v);

// Parse INT8 / BIGINT (OID 20) as JS BigInt for exact paise arithmetic.
types.setTypeParser(20, (v) => BigInt(v));

const connectionString =
  process.env.NODE_ENV === 'test'
    ? process.env.TEST_DATABASE_URL
    : process.env.DATABASE_URL;

const pool = new Pool({ connectionString });

async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {
      // Ignore rollback errors after an earlier failure.
    }
    throw err;
  } finally {
    client.release();
  }
}

function toJsonSafe(value) {
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (value === null || value === undefined) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(toJsonSafe);
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = toJsonSafe(v);
    }
    return out;
  }
  return value;
}

module.exports = {
  pool,
  withTransaction,
  toJsonSafe,
};
