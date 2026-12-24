import { config } from '../../config.js';
import { one, many, query } from '../../db.js';
import { encryptSecret, decryptSecret, encryptionReady, totp } from '../../lib/crypto.js';
import { logEvent, audit } from '../audit.service.js';
import * as angel from './angel.client.js';

let memorySession = null; // { clientId, apiKey, jwt, feedToken, refreshToken, expiry }

export function brokerState() {
  return {
    configured: false,
    client_id: null,
    has_api_key: false,
    has_pin: false,
    has_totp: false,
    encryption_ready: encryptionReady(),
    state: 'not_configured',
    session_status: 'disconnected',
    last_connected_at: null,
    session_expires_at: null,
    last_verified_at: null,
    error: null,
  };
}

async function activeCredentialRow() {
  return one(`SELECT * FROM broker_credentials WHERE is_active = true ORDER BY id DESC LIMIT 1`);
}

export async function getCredentialsDecrypted(credentialRow = null) {
  const row = credentialRow || (await activeCredentialRow());
  if (!row) return null;
  return {
    id: row.id,
    client_id: row.client_id,
    api_key: decryptSecret(row.api_key_encrypted),
    pin: decryptSecret(row.pin_encrypted),
    totp_secret: decryptSecret(row.totp_secret_encrypted),
  };
}

export async function checkRateLimiterAllowed(limiter) {
  const slot = limiter.canRequest();
  return slot.allowed;
}

export async function saveCredentials(body, actor = 'operator') {
  if (!encryptionReady()) {
    const error = new Error('Credential encryption key is not configured.');
    error.status = 409;
    throw error;
  }
  const clientId = String(body.client_id || '').trim();
  const apiKey = String(body.api_key || '').trim();
  const pin = String(body.pin || '').trim();
  const totpSecret = String(body.totp_secret || '').trim().replace(/[\s-]/g, '');
  if (!clientId || !apiKey || !pin || !totpSecret) {
    const error = new Error('client_id, api_key, pin and totp_secret are required.');
    error.status = 422;
    throw error;
  }
  const existing = await activeCredentialRow();
  if (existing && existing.client_id === clientId) {
    await query(
      `UPDATE broker_credentials SET api_key_encrypted = $1, pin_encrypted = $2, totp_secret_encrypted = $3, updated_at = now() WHERE id = $4`,
      [encryptSecret(apiKey), encryptSecret(pin), encryptSecret(totpSecret), existing.id],
    );
  } else {
    await query(`UPDATE broker_credentials SET is_active = false WHERE is_active = true`);
    await query(
      `INSERT INTO broker_credentials (client_id, api_key_encrypted, pin_encrypted, totp_secret_encrypted, is_active)
       VALUES ($1,$2,$3,$4,true)`,
      [clientId, encryptSecret(apiKey), encryptSecret(pin), encryptSecret(totpSecret)],
    );
  }
  memorySession = null;
  await audit(actor, 'save_broker_credentials', 'broker_credentials', clientId);
  await logEvent('info', 'broker', 'Angel One credentials saved (encrypted).');
  return { ok: true, client_id: clientId, message: 'Credentials saved and encrypted.' };
}

export async function updateCredentials(body, actor = 'operator') {
  const existing = await activeCredentialRow();
  if (!existing) {
    const error = new Error('No saved credentials to update.');
    error.status = 404;
    throw error;
  }
  if (!encryptionReady()) {
    const error = new Error('Credential encryption key is not configured.');
    error.status = 409;
    throw error;
  }
  const clientId = String(body.client_id || existing.client_id).trim();
  const apiKey = body.api_key ? String(body.api_key).trim() : null;
  const pin = body.pin ? String(body.pin).trim() : null;
  const totpSecret = body.totp_secret ? String(body.totp_secret).trim().replace(/[\s-]/g, '') : null;
  if (clientId !== existing.client_id) {
    if (!apiKey || !pin || !totpSecret) {
      const error = new Error('Changing Client ID requires a new API key, PIN and TOTP secret.');
      error.status = 422;
      throw error;
    }
    await query(
      `UPDATE broker_credentials SET is_active = false WHERE id = $1`,
      [existing.id],
    );
    await query(
      `INSERT INTO broker_credentials (client_id, api_key_encrypted, pin_encrypted, totp_secret_encrypted, is_active)
       VALUES ($1,$2,$3,$4,true)`,
      [clientId, encryptSecret(apiKey), encryptSecret(pin), encryptSecret(totpSecret)],
    );
  } else {
    await query(
      `UPDATE broker_credentials SET
         api_key_encrypted = COALESCE($1, api_key_encrypted),
         pin_encrypted = COALESCE($2, pin_encrypted),
         totp_secret_encrypted = COALESCE($3, totp_secret_encrypted),
         updated_at = now()
       WHERE id = $4`,
      [apiKey ? encryptSecret(apiKey) : null, pin ? encryptSecret(pin) : null, totpSecret ? encryptSecret(totpSecret) : null, existing.id],
    );
  }
  memorySession = null;
  await audit(actor, 'update_broker_credentials', 'broker_credentials', clientId);
  await logEvent('info', 'broker', 'Angel One credentials updated.');
  return { ok: true, client_id: clientId, message: 'Credentials updated and encrypted.' };
}

async function latestSessionRow(clientId) {
  return one(
    `SELECT * FROM broker_sessions WHERE client_id = $1 ORDER BY id DESC LIMIT 1`,
    [clientId],
  );
}

export async function connectBroker(actor = 'operator', force = false) {
  const cred = await getCredentialsDecrypted();
  if (!cred) {
    const error = new Error('Angel One credentials are not configured.');
    error.status = 409;
    throw error;
  }
  if (memorySession && !force && memorySession.expiresAt > Date.now() + 5 * 60_000) {
    return { ok: true, already_connected: true, message: 'Broker session is already active.' };
  }
  let code;
  try {
    code = totp(cred.totp_secret);
  } catch (error) {
    throw error;
  }
  try {
    const data = await angel.loginByPassword({
      apiKey: cred.api_key,
      clientId: cred.client_id,
      pin: cred.pin,
      totp: code,
    });
    if (!data?.jwtToken) throw new Error('Angel One login did not return a JWT token.');
    const expiresAt = new Date(Date.now() + 23 * 3600_000);
    memorySession = {
      clientId: cred.client_id,
      apiKey: cred.api_key,
      jwt: data.jwtToken,
      feedToken: data.feedToken,
      refreshToken: data.refreshToken,
      expiresAt: expiresAt.getTime(),
    };
    await query(`UPDATE broker_sessions SET status = 'superseded', updated_at = now() WHERE client_id = $1 AND status = 'connected'`, [cred.client_id]);
    await query(
      `INSERT INTO broker_sessions (client_id, jwt_encrypted, feed_token_encrypted, refresh_token_encrypted, status, expires_at, last_connected_at, last_verified_at)
       VALUES ($1,$2,$3,$4,'connected',$5,now(),now())`,
      [cred.client_id, encryptSecret(data.jwtToken), encryptSecret(data.feedToken), encryptSecret(data.refreshToken), expiresAt],
    );
    await audit(actor, 'broker_connect', 'broker_session', cred.client_id);
    await logEvent('info', 'broker', 'Angel One session connected.');
    return { ok: true, message: 'Connected to Angel One.', expires_at: expiresAt.toISOString() };
  } catch (error) {
    await query(
      `INSERT INTO broker_sessions (client_id, status, error)
       VALUES ($1,'connection_failed',$2)`,
      [cred.client_id, error.message],
    );
    await logEvent('error', 'broker', 'Angel One connection failed.', { error: error.message });
    return { ok: false, message: error.message };
  }
}

export async function restoreSession() {
  if (memorySession) return memorySession;
  const row = await one(`SELECT * FROM broker_sessions WHERE status = 'connected' ORDER BY id DESC LIMIT 1`);
  if (!row) {
    // Try to restore from credentials with a fresh login if possible.
  }
  if (!row) return null;
  const cred = await getCredentialsDecrypted(
    await one(`SELECT * FROM broker_credentials WHERE client_id = $1 AND is_active = true LIMIT 1`, [row.client_id]),
  );
  if (!cred) return null;
  try {
    memorySession = {
      clientId: row.client_id,
      apiKey: cred.api_key,
      jwt: decryptSecret(row.jwt_encrypted),
      feedToken: decryptSecret(row.feed_token_encrypted),
      refreshToken: decryptSecret(row.refresh_token_encrypted),
      expiresAt: row.expires_at ? new Date(row.expires_at).getTime() : Date.now() - 1,
    };
  } catch {
    return null;
  }
  return memorySession;
}

export function getMemorySession() {
  return memorySession;
}

export async function ensureSession() {
  const restored = await restoreSession();
  if (restored && restored.expiresAt > Date.now() + 60_000) return restored;
  const credRow = await activeCredentialRow();
  if (!credRow) return null;
  try {
    const result = await connectBroker('system', false);
    if (result.ok) return memorySession;
  } catch {
    return null;
  }
  return null;
}

export async function testConnection() {
  const result = await connectBroker('operator', true);
  if (!result.ok) return result;
  try {
    const profile = await angel.getProfile({
      apiKey: memorySession.apiKey,
      jwt: memorySession.jwt,
      clientId: memorySession.clientId,
    });
    await query(`UPDATE broker_sessions SET last_verified_at = now() WHERE client_id = $1 AND status = 'connected'`, [memorySession.clientId]);
    return { ok: true, message: `Connection verified for ${profile.data?.clientcode || memorySession.clientId}.` };
  } catch (error) {
    return { ok: false, message: `Connected but profile verification failed: ${error.message}` };
  }
}

export async function refreshBrokerSession(actor = 'operator') {
  const session = await restoreSession();
  const cred = await getCredentialsDecrypted();
  if (!cred) return { ok: false, message: 'Angel One credentials are not configured.' };
  if (session?.refreshToken) {
    try {
      const data = await angel.generateTokens({
        apiKey: cred.api_key,
        clientId: cred.client_id,
        refreshToken: session.refreshToken,
      });
      if (data?.jwtToken) {
        memorySession = {
          ...session,
          apiKey: cred.api_key,
          jwt: data.jwtToken,
          feedToken: data.feedToken || session.feedToken,
          refreshToken: data.refreshToken || session.refreshToken,
          expiresAt: Date.now() + 23 * 3600_000,
        };
        await query(
          `UPDATE broker_sessions SET jwt_encrypted = $1, feed_token_encrypted = $2, refresh_token_encrypted = $3,
             status = 'connected', error = null, expires_at = now() + interval '23 hours', last_verified_at = now(), updated_at = now()
           WHERE client_id = $4 AND status = 'connected'`,
          [
            encryptSecret(memorySession.jwt),
            encryptSecret(memorySession.feedToken),
            encryptSecret(memorySession.refreshToken),
            cred.client_id,
          ],
        );
        await audit(actor, 'broker_refresh', 'broker_session', cred.client_id);
        return { ok: true, message: 'Broker session refreshed.', expires_at: new Date(memorySession.expiresAt).toISOString() };
      }
    } catch {
      // Fall through to a fresh login.
    }
  }
  return connectBroker(actor, true);
}

export async function logoutBroker(actor = 'operator') {
  memorySession = null;
  await query(`UPDATE broker_sessions SET status = 'logged_out', updated_at = now() WHERE status = 'connected'`);
  await audit(actor, 'broker_logout', 'broker_session', null);
  return { ok: true, message: 'Broker session ended.' };
}

export async function brokerStatus() {
  const credRow = await activeCredentialRow();
  const base = brokerState();
  if (!credRow) {
    base.encryption_ready = encryptionReady();
    return base;
  }
  const sessionRow = await latestSessionRow(credRow.client_id);
  base.client_id = credRow.client_id;
  base.configured = true;
  base.has_api_key = Boolean(credRow.api_key_encrypted);
  base.has_pin = Boolean(credRow.pin_encrypted);
  base.has_totp = Boolean(credRow.totp_secret_encrypted);
  base.encryption_ready = encryptionReady();
  const liveSession = memorySession || (await restoreSession());
  const healthy = liveSession && liveSession.expiresAt > Date.now() + 60_000;
  if (healthy) {
    base.state = 'connected';
    base.session_status = 'connected';
  } else if (sessionRow?.status === 'connected' && sessionRow.expires_at && new Date(sessionRow.expires_at).getTime() <= Date.now()) {
    base.state = 'session_expired';
    base.session_status = 'expired';
  } else if (sessionRow?.status === 'connection_failed') {
    base.state = 'connection_failed';
    base.session_status = 'connection_failed';
  } else if (sessionRow?.status === 'logged_out') {
    base.state = 'configured';
    base.session_status = 'logged_out';
  } else {
    base.state = 'configured';
    base.session_status = sessionRow?.status || 'disconnected';
  }
  if (sessionRow) {
    base.last_connected_at = sessionRow.last_connected_at;
    base.session_expires_at = sessionRow.expires_at;
    base.last_verified_at = sessionRow.last_verified_at;
    base.error = base.session_status === 'connected' ? null : sessionRow.error;
  }
  base.connected = base.state === 'connected';
  base.session = liveSession ? { client_id: liveSession.clientId, expires_at: new Date(liveSession.expiresAt).toISOString() } : null;
  return base;
}

export async function brokerDiagnostics() {
  return {
    limiters: angel.limiterDiagnostics(),
  };
}

export async function recentSessions(limit = 20) {
  return many(`SELECT id, client_id, status, error, expires_at, last_connected_at, last_verified_at, created_at FROM broker_sessions ORDER BY id DESC LIMIT $1`, [limit]);
}

let liveFundsCache = { at: 0, data: null };

export async function getLiveFunds({ force = false, cacheMs = 15_000 } = {}) {
  if (!force && liveFundsCache.data && Date.now() - liveFundsCache.at < cacheMs) {
    return liveFundsCache.data;
  }
  const session = await ensureSession();
  if (!session) throw new Error('No Angel One session available.');
  const data = await angel.getRms({
    apiKey: session.apiKey,
    jwt: session.jwt,
    clientId: session.clientId,
  });
  liveFundsCache = { at: Date.now(), data };
  return data;
}

const round2 = (value) => Math.round(Number(value) * 100) / 100;

// Live balances from Angel One RMS. Configured capital is today's opening
// balance (net minus today's M2M once), available is the RMS available cash
// (which already reflects margin used by open positions).
export function mapLiveAccountSnapshot(funds) {
  const num = (value) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  };
  const net = num(funds?.net);
  const available = num(funds?.availablecash ?? funds?.availableCash ?? funds?.available_cash);
  const realized = num(funds?.m2mrealized) ?? 0;
  const unrealized = num(funds?.m2munrealized) ?? 0;
  const opening = net == null ? null : round2(net - realized - unrealized);
  return {
    configured: opening,
    available,
    equity: net,
    realized_today: realized,
    unrealized_today: unrealized,
  };
}

export async function getLiveAccountSnapshot({ force = false } = {}) {
  const funds = await getLiveFunds({ force });
  return mapLiveAccountSnapshot(funds);
}
