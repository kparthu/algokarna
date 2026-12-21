import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(path.resolve(__dirname, '..', '..', '.env'), 'utf8');
const match = envText.match(/^KARNA_DATABASE_URL=(.*)$/m);
const rawUrl = (match?.[1] || '').trim().replace(/^["']|["']$/g, '');
if (!rawUrl) throw new Error('KARNA_DATABASE_URL missing');
const target = new URL(rawUrl);
const testName = 'karna_rebuild_test';
const adminUrl = new URL(rawUrl);
adminUrl.pathname = '/postgres';
const client = new pg.Client({ connectionString: adminUrl.toString() });
await client.connect();
const exists = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [testName]);
if (exists.rowCount === 0) {
  await client.query(`CREATE DATABASE "${testName}"`);
  console.log(`[test-db] created ${testName}`);
} else {
  console.log(`[test-db] ${testName} exists`);
}
await client.end();
const testUrl = new URL(rawUrl);
testUrl.pathname = `/${testName}`;
console.log(`[test-db] url host=${testUrl.host} db=${testName}`);
