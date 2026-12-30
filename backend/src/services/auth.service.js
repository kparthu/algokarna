import crypto from 'node:crypto';
import { config } from '../config.js';
import { one, query, transaction } from '../db.js';
import { sha256, randomToken, safeEqual } from '../lib/crypto.js';
import { istParts, nextIstMidnight } from '../lib/time.js';
import { audit, logEvent } from './audit.service.js';
import { isMaintenanceLocked } from './maintenance.service.js';

// In-memory login throttle (per source IP).
const attempts = new Map();
// Throttle session last_seen_at writes; every request would otherwise write.
const lastSeenWrites = new Map();
const LAST_SEEN_WRITE_INTERVAL_MS = 5 * 60_000;

export function dailyCode(date = new Date()) {
  const p = istParts(date);
  return `${String(p.day).padStart(2, '0')}${String(p.month).padStart(2, '0')}${p.year}`;
}

function checkScrypt(password, stored) {
  if (!stored || !stored.startsWith('scrypt$')) return false;
  const [, salt, hash] = stored.split('$');
  const derived = crypto.scryptSync(String(password), salt, 32);
  return safeEqual(derived.toString('hex'), hash);
}

function throttleKey(req) {
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

export function checkThrottle(req) {
  const key = throttleKey(req);
  const entry = attempts.get(key);
  if (!entry) return { allowed: true };
  const now = Date.now();
  if (entry.lockedUntil && entry.lockedUntil > now) {
    return { allowed: false, retryAfterSeconds: Math.ceil((entry.lockedUntil - now) / 1000) };
  }
  if (now - entry.windowStart > config.loginWindowMs) {
    attempts.delete(key);
  }
  return { allowed: true };
}

function recordFailure(req) {
  const key = throttleKey(req);
  const now = Date.now();
  const entry = attempts.get(key) || { count: 0, windowStart: now, lockedUntil: 0 };
  if (now - entry.windowStart > config.loginWindowMs) {
    entry.count = 0;
    entry.windowStart = now;
  }
  entry.count += 1;
  if (entry.count >= config.loginMaxAttempts) entry.lockedUntil = now + config.loginLockMs;
  attempts.set(key, entry);
}

function clearFailures(req) {
  attempts.delete(throttleKey(req));
}

export async function login(code, req) {
  const throttle = checkThrottle(req);
  if (!throttle.allowed) {
    const error = new Error('Too many failed attempts. Try again later.');
    error.status = 429;
    error.retryAfter = throttle.retryAfterSeconds;
    throw error;
  }
  const submitted = String(code || '').trim();
  const isDaily = safeEqual(submitted, dailyCode());
  const isAdmin = config.adminPasswordHash ? checkScrypt(submitted, config.adminPasswordHash) : false;
  if (!isDaily && !isAdmin) {
    recordFailure(req);
    const error = new Error('Access code rejected.');
    error.status = 401;
    throw error;
  }
  clearFailures(req);

  const user = await one(`SELECT * FROM users WHERE username = 'operator' LIMIT 1`);
  if (!user) throw new Error('Operator user is not seeded.');
  const token = randomToken(32);
  const csrf = randomToken(24);
  const expiresAt = new Date(Date.now() + config.sessionHours * 3600_000);
  await query(
    `INSERT INTO sessions (user_id, token_hash, csrf_hash, auth_method, ip_address, user_agent, expires_at, last_seen_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,now())`,
    [
      user.id,
      sha256(token),
      sha256(csrf),
      isAdmin ? 'admin_password' : 'daily_code',
      req.ip || null,
      req.headers['user-agent'] || null,
      expiresAt,
    ],
  );
  await query(`UPDATE users SET last_login_at = now() WHERE id = $1`, [user.id]);
  await audit('operator', 'login', 'session', user.id, { method: isAdmin ? 'admin_password' : 'daily_code' });
  await logEvent('info', 'auth', 'Operator signed in.');
  return { token, csrf, expiresAt, user };
}

export function setAuthCookies(res, token, csrf, expiresAt) {
  const common = {
    httpOnly: false,
    sameSite: 'lax',
    secure: config.cookieSecure,
    expires: expiresAt,
    path: '/',
  };
  res.cookie(config.sessionCookie, token, { ...common, httpOnly: true });
  res.cookie(config.csrfCookie, csrf, common);
}

export function clearAuthCookies(res) {
  res.clearCookie(config.sessionCookie, { path: '/' });
  res.clearCookie(config.csrfCookie, { path: '/' });
}

export async function resolveSession(req) {
  const token = req.cookies?.[config.sessionCookie];
  if (!token) return null;
  const row = await one(
    `SELECT s.*, u.username, u.display_name, u.role
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()
      LIMIT 1`,
    [sha256(token)],
  );
  if (!row) return null;
  const now = Date.now();
  const previous = lastSeenWrites.get(row.id) || 0;
  if (!isMaintenanceLocked() && now - previous >= LAST_SEEN_WRITE_INTERVAL_MS) {
    lastSeenWrites.set(row.id, now);
    if (lastSeenWrites.size > 5000) {
      for (const [id, at] of lastSeenWrites) {
        if (now - at > LAST_SEEN_WRITE_INTERVAL_MS) lastSeenWrites.delete(id);
      }
    }
    await query(`UPDATE sessions SET last_seen_at = now() WHERE id = $1`, [row.id]).catch(() => {});
  }
  return row;
}

export async function revokeSession(req) {
  const token = req.cookies?.[config.sessionCookie];
  if (!token) return;
  await query(`UPDATE sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL`, [sha256(token)]);
}

export function publicConfig() {
  return {
    app_name: config.appName,
    app_version: config.appVersion,
    environment: config.environment,
    timezone: config.timezone,
    session_hours: config.sessionHours,
    mode: config.tradingMode,
    live_trading_enabled: config.liveTradingEnabled,
    next_code_rotation: nextIstMidnight().toISOString(),
    build_stage: 'clean-room-v2',
  };
}
