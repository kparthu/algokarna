import { query, one, many } from '../db.js';

export async function logEvent(level, category, message, detail = null, mode = null) {
  const safeMode = mode === 'paper' || mode === 'live' ? mode : null;
  try {
    await query(
      `INSERT INTO system_events (level, category, message, detail, mode) VALUES ($1,$2,$3,$4,$5)`,
      [level, category, message, detail, safeMode],
    );
  } catch (error) {
    console.error('[event] could not persist event:', error.message);
  }
}

export async function audit(actor, action, entity, entityId, detail = null, mode = null) {
  const safeMode = mode === 'paper' || mode === 'live' ? mode : null;
  try {
    await query(
      `INSERT INTO audit_logs (actor, action, entity, entity_id, detail, mode) VALUES ($1,$2,$3,$4,$5,$6)`,
      [actor || 'system', action, entity, entityId == null ? null : String(entityId), detail, safeMode],
    );
  } catch (error) {
    console.error('[audit] could not persist audit:', error.message);
  }
}

// Mode-scoped activity hides untagged legacy trade events. It never assigns
// those ambiguous rows to a mode; operators review them in mode_isolation_audit.
export async function recentEvents(limit = 50, mode = null) {
  if (mode === 'paper' || mode === 'live') {
    return many(
      `SELECT * FROM system_events
        WHERE mode = $2 OR (mode IS NULL AND category NOT IN ('execution', 'risk'))
        ORDER BY ts DESC LIMIT $1`,
      [limit, mode],
    );
  }
  return many(`SELECT * FROM system_events ORDER BY ts DESC LIMIT $1`, [limit]);
}

export async function recentAudit(limit = 50, mode = null) {
  if (mode === 'paper' || mode === 'live') {
    return many(
      `SELECT * FROM audit_logs
        WHERE mode = $2 OR (mode IS NULL AND action NOT IN
          ('paper_entry', 'exit_position', 'stop_modification', 'decision', 'set_mode', 'arm_live'))
        ORDER BY ts DESC LIMIT $1`,
      [limit, mode],
    );
  }
  return many(`SELECT * FROM audit_logs ORDER BY ts DESC LIMIT $1`, [limit]);
}
