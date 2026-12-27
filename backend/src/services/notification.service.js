import { query, many } from '../db.js';

// Local desktop notifications are queued for the tray controller. Delivery
// failures must never interrupt trading or position management.
export async function enqueueLocalNotification({
  level = 'info',
  category = null,
  title,
  body = '',
  entityId = null,
  mode = null,
} = {}) {
  const safeTitle = String(title ?? '').trim().slice(0, 120);
  if (!safeTitle) return null;
  const safeMode = mode === 'paper' || mode === 'live' ? mode : null;
  try {
    const result = await query(
      `INSERT INTO local_notifications (level, category, title, body, entity_id, mode)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [String(level || 'info'), category, safeTitle, String(body ?? '').slice(0, 500), entityId == null ? null : String(entityId), safeMode],
    );
    return result.rows[0] ?? null;
  } catch (error) {
    console.error('[notification] could not queue local notification:', error.message);
    return null;
  }
}

// Trade alerts are visible only in their own mode. Untagged legacy entry/exit
// alerts are ambiguous history and are excluded from both modes.
export async function getPendingLocalNotifications(limit = 20, mode = null) {
  const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
  if (mode === 'paper' || mode === 'live') {
    return many(
      `SELECT id, ts, level, category, title, body, entity_id, mode
         FROM local_notifications
        WHERE acknowledged_at IS NULL
          AND (mode = $2 OR (mode IS NULL AND coalesce(category, '') NOT IN ('entry', 'exit')))
        ORDER BY id ASC
        LIMIT $1`,
      [safeLimit, mode],
    );
  }
  return many(
    `SELECT id, ts, level, category, title, body, entity_id, mode
       FROM local_notifications
      WHERE acknowledged_at IS NULL
      ORDER BY id ASC
      LIMIT $1`,
    [safeLimit],
  );
}

export async function ackLocalNotifications(ids = []) {
  const safeIds = [...new Set(
    (Array.isArray(ids) ? ids : [])
      .map((value) => Number(value))
      .filter((value) => Number.isInteger(value) && value > 0),
  )].slice(0, 100);
  if (!safeIds.length) return 0;
  const result = await query(
    `UPDATE local_notifications
        SET acknowledged_at = now()
      WHERE id = ANY($1::bigint[]) AND acknowledged_at IS NULL`,
    [safeIds],
  );
  return result.rowCount ?? 0;
}
