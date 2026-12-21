export function requireFields(body, fields) {
  const missing = fields.filter((field) => body?.[field] === undefined || body?.[field] === null || body?.[field] === '');
  if (missing.length) {
    const error = new Error(`Missing required field(s): ${missing.join(', ')}`);
    error.status = 422;
    throw error;
  }
}

export function toNumber(value, fallback = null) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function pagination(query, defaults = { limit: 100, offset: 0 }) {
  const limit = Math.min(Math.max(Number(query.limit) || defaults.limit, 1), 500);
  const offset = Math.max(Number(query.offset) || defaults.offset, 0);
  return { limit, offset };
}
