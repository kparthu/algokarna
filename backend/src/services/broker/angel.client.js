import { config } from '../../config.js';
import { RateLimiter } from '../../lib/rateLimiter.js';
import { logEvent } from '../audit.service.js';

const BASE_HEADERS = {
  'Content-Type': 'application/json',
  Accept: 'application/json',
  'X-UserType': 'USER',
  'X-SourceID': 'WEB',
  'X-ClientLocalIP': '127.0.0.1',
  'X-ClientPublicIP': '127.0.0.1',
  'X-MACAddress': '00:11:22:33:44:55',
};

export const limiters = {
  auth: new RateLimiter({ minIntervalMs: 1000, maxPerMinute: 30, cooldownMs: 60_000 }),
  quote: new RateLimiter({ minIntervalMs: 500, maxPerMinute: 120, cooldownMs: 30_000 }),
  // Angel One historical candles: docs allow 3/sec and 120/min, but the gateway
  // randomly answers 403 "exceeding access rate" even under the limits. Keep a
  // wide gap and a short cooldown; callers retry a few times with a pause.
  historical: new RateLimiter({ minIntervalMs: 2000, maxPerMinute: 25, cooldownMs: 6000 }),
  orders: new RateLimiter({ minIntervalMs: 250, maxPerMinute: 60, cooldownMs: 15_000 }),
};

export class AngelApiError extends Error {
  constructor(message, status, payload) {
    super(message);
    this.status = status;
    this.payload = payload;
    this.rateLimited = status === 429 || /access denied because of exceeding access rate/i.test(message);
  }
}

function headers(apiKey, jwt, clientId) {
  return {
    ...BASE_HEADERS,
    'X-PrivateKey': apiKey || '',
    ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}),
    ...(clientId ? { 'X-ClientCode': clientId } : {}),
  };
}

export async function angelRequest(path, { method = 'POST', body, apiKey, jwt, clientId, limiter = limiters.quote, timeoutMs = 12_000 } = {}) {
  let slot = limiter.canRequest();
  // A short minimum-spacing wait (not a rate-limit cooldown) is safe to wait out.
  // Two calls in a row, such as login then getProfile, otherwise fail at once.
  if (!slot.allowed && limiter.cooldownUntil <= Date.now() && slot.waitMs <= 3000) {
    await new Promise((resolve) => setTimeout(resolve, slot.waitMs + 25));
    slot = limiter.canRequest();
  }
  if (!slot.allowed) {
    throw new AngelApiError(`Rate limiter cooldown active; retry in ${Math.ceil(slot.waitMs / 1000)}s.`, 429, null);
  }
  limiter.markRequest();
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${config.angelBaseUrl}${path}`, {
      method,
      headers: headers(apiKey, jwt, clientId),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      // Angel occasionally returns plain-text rate limit errors.
    }
    const duration = Date.now() - started;
    // The Angel One gateway can reject a request with HTTP 200 and an HTML
    // "Request Rejected" page. Treat that as a blocked endpoint with a cooldown.
    if (/Request Rejected/i.test(text || '')) {
      const cooldown = 5 * 60_000;
      limiter.cooldownUntil = Date.now() + cooldown;
      limiter.stats.rateLimitErrors += 1;
      limiter.stats.lastErrorAt = new Date().toISOString();
      limiter.stats.nextRetryAt = new Date(limiter.cooldownUntil).toISOString();
      throw new AngelApiError(
        'Angel One gateway rejected the request (Request Rejected). This endpoint is blocked from this network.',
        403,
        null,
      );
    }
    if (response.ok && text && payload === null) {
      limiter.markError(duration);
      throw new AngelApiError('Angel One returned a non-JSON response.', 502, null);
    }
    const message = payload?.message || text || `Angel One HTTP ${response.status}`;
    const rateLimited = response.status === 429 || /access denied because of exceeding access rate/i.test(text || '');
    if (rateLimited) {
      const cooldown = limiter.markRateLimited(duration);
      throw new AngelApiError(`Angel One rate limit reached (cooldown ${Math.round(cooldown / 1000)}s): ${message}`, 429, payload);
    }
    if (!response.ok || payload?.status === false || payload?.success === false) {
      limiter.markError(duration);
      throw new AngelApiError(message, response.status, payload);
    }
    limiter.markSuccess(duration);
    return payload;
  } catch (error) {
    if (error instanceof AngelApiError) throw error;
    const duration = Date.now() - started;
    limiter.markError(duration);
    if (error.name === 'AbortError') {
      throw new AngelApiError(`Angel One request timed out after ${timeoutMs}ms.`, 504, null);
    }
    throw new AngelApiError(error.message || 'Angel One request failed.', 502, null);
  } finally {
    clearTimeout(timer);
  }
}

export async function loginByPassword({ apiKey, clientId, pin, totp }) {
  const payload = await angelRequest('/rest/auth/angelbroking/user/v1/loginByPassword', {
    body: { clientcode: clientId, password: pin, totp },
    apiKey,
    clientId,
    limiter: limiters.auth,
  });
  return payload.data;
}

export async function generateTokens({ apiKey, clientId, refreshToken }) {
  const payload = await angelRequest('/rest/auth/angelbroking/jwt/v1/generateTokens', {
    body: { refreshToken },
    apiKey,
    clientId,
    limiter: limiters.auth,
  });
  return payload.data;
}

export async function getProfile({ apiKey, jwt, clientId }) {
  return angelRequest('/rest/secure/angelbroking/user/v1/getProfile', {
    method: 'GET',
    apiKey,
    jwt,
    clientId,
    limiter: limiters.auth,
  });
}

export async function getQuotes({ apiKey, jwt, clientId, exchangeTokens, mode = 'FULL' }) {
  const payload = await angelRequest('/rest/secure/angelbroking/market/v1/quote', {
    body: { mode, exchangeTokens },
    apiKey,
    jwt,
    clientId,
    limiter: limiters.quote,
  });
  return payload.data?.fetched ?? [];
}

export async function getCandles({ apiKey, jwt, clientId, exchange, symbolToken, interval, from, to }) {
  const payload = await angelRequest('/rest/secure/angelbroking/historical/v1/getCandleData', {
    body: { exchange, symboltoken: String(symbolToken), interval, fromdate: from, todate: to },
    apiKey,
    jwt,
    clientId,
    limiter: limiters.historical,
  });
  const rows = Array.isArray(payload?.data) ? payload.data : [];
  return rows.map((row) => ({
    ts: new Date(row[0]),
    open: Number(row[1]),
    high: Number(row[2]),
    low: Number(row[3]),
    close: Number(row[4]),
    volume: Number(row[5]) || 0,
  }));
}

export async function placeOrder({ apiKey, jwt, clientId, order }) {
  return angelRequest('/rest/secure/angelbroking/order/v1/placeOrder', {
    body: order,
    apiKey,
    jwt,
    clientId,
    limiter: limiters.orders,
  });
}

export async function modifyOrder({ apiKey, jwt, clientId, order }) {
  return angelRequest('/rest/secure/angelbroking/order/v1/modifyOrder', {
    body: order,
    apiKey,
    jwt,
    clientId,
    limiter: limiters.orders,
  });
}

export async function cancelOrder({ apiKey, jwt, clientId, orderId, variety = 'NORMAL' }) {
  return angelRequest('/rest/secure/angelbroking/order/v1/cancelOrder', {
    body: { orderid: orderId, variety },
    apiKey,
    jwt,
    clientId,
    limiter: limiters.orders,
  });
}

export async function getOrderBook({ apiKey, jwt, clientId }) {
  const payload = await angelRequest('/rest/secure/angelbroking/order/v1/getOrderBook', {
    method: 'GET',
    apiKey,
    jwt,
    clientId,
    limiter: limiters.orders,
  });
  return payload.data ?? [];
}

export async function getPositions({ apiKey, jwt, clientId }) {
  const payload = await angelRequest('/rest/secure/angelbroking/portfolio/v1/getPositions', {
    method: 'GET',
    apiKey,
    jwt,
    clientId,
    limiter: limiters.orders,
  });
  return payload.data ?? [];
}

export async function getRms({ apiKey, jwt, clientId }) {
  const payload = await angelRequest('/rest/secure/angelbroking/user/v1/getRMS', {
    method: 'GET',
    apiKey,
    jwt,
    clientId,
    limiter: limiters.auth,
  });
  return payload.data ?? payload;
}

export function limiterDiagnostics() {
  return Object.fromEntries(
    Object.entries(limiters).map(([name, limiter]) => [name, limiter.snapshot()]),
  );
}

export function logBrokerError(message, error) {
  void logEvent('error', 'broker', message, { error: error?.message ?? String(error) });
}
