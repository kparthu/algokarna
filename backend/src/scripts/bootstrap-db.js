import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.resolve(__dirname, '..', '..', '.env');

// Normalise the legacy SQLAlchemy URL into a node-postgres URL pointing at a NEW database.
if (existsSync(envPath)) {
  let text = readFileSync(envPath, 'utf8');
  text = text.replace(/^KARNA_DATABASE_URL=(["\']?)(postgresql)(\+psycopg)?:\/\//m, 'KARNA_DATABASE_URL=$1postgresql://');
  text = text.replace(/(KARNA_DATABASE_URL=["']?postgresql:\/\/[^\n]*\/)karna(["']?\s*$)/m, '$1karna_rebuild$2');
  writeFileSync(envPath, text, 'utf8');
}

// Reload after rewrite.
const envText = readFileSync(envPath, 'utf8');
const match = envText.match(/^KARNA_DATABASE_URL=(.*)$/m);
const rawUrl = (match?.[1] || '').trim().replace(/^["']|["']$/g, '');
if (!rawUrl) throw new Error('KARNA_DATABASE_URL missing in backend/.env');
const target = new URL(rawUrl);
const dbName = target.pathname.replace(/^\//, '');
const adminUrl = new URL(rawUrl);
adminUrl.pathname = '/postgres';

const { Client } = pg;
const client = new Client({ connectionString: adminUrl.toString() });
await client.connect();
const exists = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
if (exists.rowCount === 0) {
  const safe = dbName.replace(/[^a-zA-Z0-9_]/g, '');
  await client.query(`CREATE DATABASE "${safe}" OWNER "${target.username || 'postgres'}"`);
  console.log(`[bootstrap] created database ${safe}`);
} else {
  console.log(`[bootstrap] database ${dbName} already exists`);
}
await client.end();
console.log(`[bootstrap] target database ready: ${dbName}`);
