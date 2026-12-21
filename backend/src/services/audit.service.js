import { query, one, many } from '../db.js';

export async function logEvent(level, category, message, detail = null) {
  try {
    await query(
      `INSERT INTO system_events (level, category, message, detail) VALUES ($1,$2,$3,$4)`,
      [level, category, message, detail],
    );
  } catch (error) {
    console.error('[event] could not persist event:', error.message);
  }
}

export async function audit(actor, action, entity, entityId, detail = null) {
  try {
    await query(
      `INSERT INTO audit_logs (actor, action, entity, entity_id, detail) VALUES ($1,$2,$3,$4,$5)`,
      [actor || 'system', action, entity, entityId == null ? null : String(entityId), detail],
    );
  } catch (error) {
    console.error('[audit] could not persist audit:', error.message);
  }
}

export async function recentEvents(limit = 50) {
  return many(`SELECT * FROM system_events ORDER BY ts DESC LIMIT $1`, [limit]);
}

export async function recentAudit(limit = 50) {
  return many(`SELECT * FROM audit_logs ORDER BY ts DESC LIMIT $1`, [limit]);
}
