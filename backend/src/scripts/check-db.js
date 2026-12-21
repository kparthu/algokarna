import { ping, closePool } from '../db.js';

try {
  const result = await ping();
  if (!result.ok) {
    console.error('[db-check] database ping returned not-ok');
    process.exit(1);
  }
  console.log(`[db-check] ok (${result.latencyMs}ms)`);
  await closePool();
} catch (error) {
  console.error('[db-check] failed:', error.message);
  process.exit(1);
}
