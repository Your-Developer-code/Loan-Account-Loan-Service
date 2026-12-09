const { pool, toJsonSafe } = require('./db');

async function writeAuditLog(
  client,
  { userId = null, action, entity, entityId, before = null, after = null }
) {
  const safeBefore =
    before === null || before === undefined ? null : JSON.stringify(toJsonSafe(before));
  const safeAfter =
    after === null || after === undefined ? null : JSON.stringify(toJsonSafe(after));

  const res = await client.query(
    `INSERT INTO audit_log (user_id, action, entity, entity_id, before, after)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)
     RETURNING id`,
    [
      userId === null || userId === undefined ? null : String(userId),
      action,
      entity,
      String(entityId),
      safeBefore,
      safeAfter,
    ]
  );

  return { id: res.rows[0].id };
}

async function listAuditLogs({ entity, entityId, userId, limit = 100, offset = 0 } = {}) {
  const clauses = [];
  const params = [];

  if (entity) {
    params.push(entity);
    clauses.push(`entity = $${params.length}`);
  }
  if (entityId !== undefined && entityId !== null) {
    params.push(String(entityId));
    clauses.push(`entity_id = $${params.length}`);
  }
  if (userId !== undefined && userId !== null) {
    params.push(String(userId));
    clauses.push(`user_id = $${params.length}`);
  }

  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const safeOffset = Math.max(Number(offset) || 0, 0);
  params.push(safeLimit, safeOffset);

  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const res = await pool.query(
    `SELECT id, user_id, action, entity, entity_id, before, after, created_at
     FROM audit_log
     ${where}
     ORDER BY id DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );

  return { items: res.rows };
}

module.exports = {
  writeAuditLog,
  listAuditLogs,
};
