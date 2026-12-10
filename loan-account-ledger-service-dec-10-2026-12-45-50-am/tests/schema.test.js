const crypto = require('crypto');
process.env.NODE_ENV = 'test';

const { pool, withTransaction, toJsonSafe } = require('../src/db');
const { migrate } = require('../scripts/migrate');

function uid() {
  return crypto.randomBytes(6).toString('hex');
}

describe('Schema, ledger triggers, and pg type parsers', () => {
  let cashAccountId;
  let receivableAccountId;

  beforeAll(async () => {
    await migrate();
    const res = await pool.query(
      "SELECT id, code FROM accounts WHERE code IN ('CASH', 'LOAN_RECEIVABLE')"
    );
    for (const row of res.rows) {
      if (row.code === 'CASH') cashAccountId = row.id;
      if (row.code === 'LOAN_RECEIVABLE') receivableAccountId = row.id;
    }
  });

  afterAll(async () => {
    await pool.end();
  });

  test('(i) balanced transaction commits', async () => {
    const tag = `balanced-${uid()}`;
    const txId = await withTransaction(async (client) => {
      const txRes = await client.query(
        `INSERT INTO transactions (type, value_date, description)
         VALUES ('disbursement', '2026-01-15', $1)
         RETURNING id`,
        [tag]
      );
      const id = txRes.rows[0].id;

      await client.query(
        `INSERT INTO ledger_entries (transaction_id, account_id, side, amount_paise)
         VALUES ($1, $2, 'debit', $3), ($1, $4, 'credit', $3)`,
        [id.toString(), receivableAccountId.toString(), '500000', cashAccountId.toString()]
      );

      return id;
    });

    const check = await pool.query(
      'SELECT side, amount_paise FROM ledger_entries WHERE transaction_id = $1',
      [txId.toString()]
    );
    expect(check.rows).toHaveLength(2);
    const debits = check.rows
      .filter((r) => r.side === 'debit')
      .reduce((acc, r) => acc + r.amount_paise, 0n);
    const credits = check.rows
      .filter((r) => r.side === 'credit')
      .reduce((acc, r) => acc + r.amount_paise, 0n);
    expect(debits).toBe(500000n);
    expect(credits).toBe(500000n);
  });

  test('(ii) unbalanced transaction FAILS at COMMIT', async () => {
    const tag = `unbalanced-${uid()}`;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const txRes = await client.query(
        `INSERT INTO transactions (type, value_date, description)
         VALUES ('disbursement', '2026-01-16', $1)
         RETURNING id`,
        [tag]
      );
      const txId = txRes.rows[0].id;

      await client.query(
        `INSERT INTO ledger_entries (transaction_id, account_id, side, amount_paise)
         VALUES ($1, $2, 'debit', $3), ($1, $4, 'credit', $5)`,
        [
          txId.toString(),
          receivableAccountId.toString(),
          '500000',
          cashAccountId.toString(),
          '400000',
        ]
      );

      await expect(client.query('COMMIT')).rejects.toThrow(/Unbalanced ledger transaction/i);
    } finally {
      try {
        await client.query('ROLLBACK');
      } catch (_) {
        // Ignore rollback if transaction already aborted on COMMIT failure.
      }
      client.release();
    }

    const leftover = await pool.query('SELECT id FROM transactions WHERE description = $1', [tag]);
    expect(leftover.rows).toHaveLength(0);
  });

  test('(iii) UPDATE on ledger_entries fails', async () => {
    const tag = `no-update-${uid()}`;
    const entryId = await withTransaction(async (client) => {
      const txRes = await client.query(
        `INSERT INTO transactions (type, value_date, description)
         VALUES ('disbursement', '2026-01-17', $1)
         RETURNING id`,
        [tag]
      );
      const txId = txRes.rows[0].id;
      const eRes = await client.query(
        `INSERT INTO ledger_entries (transaction_id, account_id, side, amount_paise)
         VALUES ($1, $2, 'debit', $3), ($1, $4, 'credit', $3)
         RETURNING id`,
        [txId.toString(), receivableAccountId.toString(), '100000', cashAccountId.toString()]
      );
      return eRes.rows[0].id;
    });

    await expect(
      pool.query('UPDATE ledger_entries SET amount_paise = 200000 WHERE id = $1', [
        entryId.toString(),
      ])
    ).rejects.toThrow(/append-only/i);
  });

  test('(iv) DELETE on ledger_entries fails', async () => {
    const tag = `no-delete-${uid()}`;
    const entryId = await withTransaction(async (client) => {
      const txRes = await client.query(
        `INSERT INTO transactions (type, value_date, description)
         VALUES ('disbursement', '2026-01-18', $1)
         RETURNING id`,
        [tag]
      );
      const txId = txRes.rows[0].id;
      const eRes = await client.query(
        `INSERT INTO ledger_entries (transaction_id, account_id, side, amount_paise)
         VALUES ($1, $2, 'debit', $3), ($1, $4, 'credit', $3)
         RETURNING id`,
        [txId.toString(), receivableAccountId.toString(), '100000', cashAccountId.toString()]
      );
      return eRes.rows[0].id;
    });

    await expect(
      pool.query('DELETE FROM ledger_entries WHERE id = $1', [entryId.toString()])
    ).rejects.toThrow(/append-only/i);
  });

  test('(v) TRUNCATE on ledger_entries fails', async () => {
    await expect(pool.query('TRUNCATE TABLE ledger_entries')).rejects.toThrow(/append-only/i);
  });

  test('(vi) toJsonSafe converts BigInt to string and DATE stays YYYY-MM-DD', async () => {
    const tag = `types-${uid()}`;
    const txId = await withTransaction(async (client) => {
      const txRes = await client.query(
        `INSERT INTO transactions (type, value_date, description)
         VALUES ('disbursement', '2026-02-09', $1)
         RETURNING id`,
        [tag]
      );
      const id = txRes.rows[0].id;
      await client.query(
        `INSERT INTO ledger_entries (transaction_id, account_id, side, amount_paise)
         VALUES ($1, $2, 'debit', $3), ($1, $4, 'credit', $3)`,
        [id.toString(), receivableAccountId.toString(), '9876543210123', cashAccountId.toString()]
      );
      return id;
    });

    const res = await pool.query(
      `SELECT t.id AS tx_id, t.value_date, e.amount_paise
       FROM transactions t
       JOIN ledger_entries e ON e.transaction_id = t.id
       WHERE t.id = $1
       LIMIT 1`,
      [txId.toString()]
    );

    const row = res.rows[0];
    expect(typeof row.tx_id).toBe('bigint');
    expect(typeof row.amount_paise).toBe('bigint');
    expect(typeof row.value_date).toBe('string');
    expect(row.value_date).toBe('2026-02-09');

    const safe = toJsonSafe({ row, nested: [{ big: 42n }] });
    expect(typeof safe.row.tx_id).toBe('string');
    expect(safe.row.amount_paise).toBe('9876543210123');
    expect(safe.nested[0].big).toBe('42');
    expect(() => JSON.stringify(safe)).not.toThrow();
  });
});
