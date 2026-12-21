import pg from 'pg';
import { config } from './config.js';

const { Pool } = pg;

// PostgreSQL DATE columns (expiry dates) stay as plain YYYY-MM-DD strings.
// Converting them through JS Date in an IST environment shifts them by a day.
pg.types.setTypeParser(1082, (value) => value);

// All timestamps are stored as timestamptz; timezone is normalised at the edges.
export const pool = new Pool({
  connectionString: config.databaseUrl,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

pool.on('error', (error) => {
  console.error('[db] idle client error:', error.message);
});

export async function query(text, params = []) {
  const started = Date.now();
  const result = await pool.query(text, params);
  return { ...result, durationMs: Date.now() - started };
}

export async function one(text, params = []) {
  const result = await query(text, params);
  return result.rows[0] ?? null;
}

export async function many(text, params = []) {
  const result = await query(text, params);
  return result.rows;
}

export async function transaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function ping() {
  const started = Date.now();
  const result = await pool.query('SELECT 1 AS ok');
  return { ok: result.rows[0]?.ok === 1, latencyMs: Date.now() - started };
}

export async function closePool() {
  await pool.end();
}
