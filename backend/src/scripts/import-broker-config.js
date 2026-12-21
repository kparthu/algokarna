// Copies ONLY the stored Angel One credential configuration from the legacy
// "karna" database into the clean-room "karna_rebuild" database. No trading
// history, orders, positions or market candles are copied.
import crypto from 'node:crypto';
import pg from 'pg';
import { config } from '../config.js';
import { encryptSecret } from '../lib/crypto.js';
import { pool, closePool, query, one } from '../db.js';

const OLD_AAD = Buffer.from('karna.angel-one.credentials.v1');

function decryptLegacy(token) {
  if (!token || !String(token).startsWith('v1:')) throw new Error('Unsupported legacy credential format.');
  const key = Buffer.from(config.credentialEncryptionKey || '', 'base64');
  if (key.length !== 32) throw new Error('Encryption key missing or invalid.');
  const data = Buffer.from(String(token).slice(3), 'base64url');
  const nonce = data.subarray(0, 12);
  const tag = data.subarray(data.length - 16);
  const ciphertext = data.subarray(12, data.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(OLD_AAD);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

async function main() {
  const existing = await one(`SELECT client_id FROM broker_credentials WHERE is_active = true LIMIT 1`);
  if (existing) {
    console.log(`[import-broker-config] active credentials already exist for ${existing.client_id}; skipped`);
    return;
  }
  const oldUrl = new URL(config.databaseUrl);
  oldUrl.pathname = '/karna';
  const client = new pg.Client({ connectionString: oldUrl.toString() });
  await client.connect();
  let rows = [];
  try {
    const result = await client.query(
      `SELECT client_id, api_key_encrypted, pin_encrypted, totp_secret_encrypted
         FROM angel_api_credentials WHERE is_active = true ORDER BY id DESC LIMIT 1`,
    );
    rows = result.rows;
  } catch (error) {
    console.log(`[import-broker-config] legacy credential table unavailable: ${error.message}`);
  } finally {
    await client.end();
  }
  if (!rows.length) {
    console.log('[import-broker-config] no legacy credentials found');
    return;
  }
  const row = rows[0];
  const apiKey = decryptLegacy(row.api_key_encrypted);
  const pin = decryptLegacy(row.pin_encrypted);
  const totpSecret = decryptLegacy(row.totp_secret_encrypted);
  await query(
    `INSERT INTO broker_credentials (client_id, api_key_encrypted, pin_encrypted, totp_secret_encrypted, is_active)
     VALUES ($1,$2,$3,$4,true)`,
    [row.client_id, encryptSecret(apiKey), encryptSecret(pin), encryptSecret(totpSecret)],
  );
  console.log(`[import-broker-config] copied broker configuration for ${row.client_id} (no trading records copied)`);
}

try {
  await main();
} catch (error) {
  console.error('[import-broker-config] failed:', error.message);
  process.exitCode = 1;
} finally {
  await closePool();
}
