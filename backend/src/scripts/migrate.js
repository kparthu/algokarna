import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool, closePool } from '../db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, '..', 'migrations');
const MIGRATION_LOCK_KEY = 'karna_schema_migrations';

async function main() {
  const client = await pool.connect();
  try {
    // Serialise concurrent migrate runs (API start + manual run) so the same
    // migration is never applied twice at once.
    await client.query(`SELECT pg_advisory_lock(hashtext($1))`, [MIGRATION_LOCK_KEY]);
    try {
      await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
        version text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
      const files = readdirSync(migrationsDir).filter((file) => file.endsWith('.sql')).sort();
      for (const file of files) {
        const existing = await client.query('SELECT 1 FROM schema_migrations WHERE version = $1', [file]);
        if (existing.rowCount > 0) {
          console.log(`[migrate] skip ${file}`);
          continue;
        }
        const sql = readFileSync(path.join(migrationsDir, file), 'utf8');
        await client.query('BEGIN');
        try {
          await client.query(sql);
          await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
          await client.query('COMMIT');
          console.log(`[migrate] applied ${file}`);
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        }
      }
    } finally {
      await client.query(`SELECT pg_advisory_unlock(hashtext($1))`, [MIGRATION_LOCK_KEY]).catch(() => {});
    }
  } finally {
    client.release();
    await closePool();
  }
}

main().catch((error) => {
  console.error('[migrate] failed:', error.message);
  process.exit(1);
});
