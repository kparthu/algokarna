import { query, many } from '../db.js';

// Local desktop notifications are queued for the tray controller. Delivery
// failures must never interrupt trading or position management.
export async function enqueueLocalNotification({
  level = 'info',
  category = null,
  title,
  body = '',
  entityId = null,
} = {}) {
  const safeTitle = String(title ?? '').trim().slice(0, 120);
  if (!safeTitle) return null;
  try {
    const result = await query(
      `INSERT INTO local_notifications (level, category, title, body, entity_id)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [String(level || 'info'), category, safeTitle, String(body ?? '').slice(0, 500), entityId == null ? null : String(entityId)],
    );
    return result.rows[0] ?? null;
  } catch (error) {
    console.error('[notification] could not queue local notification:', error.message);
    return null;
  }
}

export async function getPendingLocalNotifications(limit = 20) {
  const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
  return many(
    `SELECT id, ts, level, category, title, body, entity_id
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
