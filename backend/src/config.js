import 'dotenv/config';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const BACKEND_DIR = path.resolve(__dirname, '..');
export const PROJECT_DIR = path.resolve(BACKEND_DIR, '..');

function loadRuntime() {
  try {
    return JSON.parse(readFileSync(path.join(PROJECT_DIR, 'scripts', 'runtime.json'), 'utf8'));
  } catch {
    return { api: { host: '127.0.0.1', port: 8787 }, frontend: { host: '127.0.0.1', port: 5170 } };
  }
}

const runtime = loadRuntime();
const env = process.env;

function bool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

function num(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const startInLive = bool(env.KARNA_START_IN_LIVE, false);
const configuredTradingMode = (env.KARNA_TRADING_MODE || 'paper').toLowerCase();

export const config = {
  appName: 'K.A.R.N.A.',
  appVersion: '2.0.0',
  bootId: crypto.randomUUID(),
  environment: env.KARNA_ENVIRONMENT || 'development',
  timezone: env.KARNA_TIMEZONE || 'Asia/Kolkata',
  // PostgreSQL connection string (node-postgres format).
  databaseUrl: env.KARNA_DATABASE_URL || 'postgresql://postgres@127.0.0.1:5433/karna_rebuild',
  apiHost: env.KARNA_API_HOST || runtime.api?.host || '127.0.0.1',
  apiPort: num(env.KARNA_API_PORT, num(runtime.api?.port, 8787)),
  frontendHost: runtime.frontend?.host || '127.0.0.1',
  frontendPort: num(runtime.frontend?.port, 5170),
  corsOrigins: (env.KARNA_CORS_ORIGINS || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean),
  sessionCookie: 'karna_session',
  csrfCookie: 'karna_csrf',
  sessionHours: num(env.KARNA_SESSION_HOURS, 12),
  cookieSecure: bool(env.KARNA_COOKIE_SECURE, false),
  adminPasswordHash: env.KARNA_ADMIN_PASSWORD_HASH || null,
  loginMaxAttempts: num(env.KARNA_LOGIN_MAX_ATTEMPTS, 5),
  loginWindowMs: num(env.KARNA_LOGIN_WINDOW_MINUTES, 10) * 60_000,
  loginLockMs: num(env.KARNA_LOGIN_LOCK_MINUTES, 15) * 60_000,

  ollamaUrl: env.KARNA_OLLAMA_URL || 'http://127.0.0.1:11434',
  ollamaTimeoutMs: num(env.KARNA_OLLAMA_TIMEOUT_SECONDS, 2) * 1000,
  aiModelPreference: env.KARNA_AI_MODEL_PREFERENCE || 'llama3.2',

  angelBaseUrl: env.KARNA_ANGEL_BASE_URL || 'https://apiconnect.angelone.in',
  angelWsUrl: env.KARNA_ANGEL_WS_URL || 'wss://smartapisocket.angelone.in/smart-stream',
  angelInstrumentUrl:
    env.KARNA_ANGEL_INSTRUMENT_URL ||
    'https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json',
  // AES-256-GCM key for broker credential encryption (base64, 32 bytes).
  credentialEncryptionKey: env.KARNA_CREDENTIAL_ENCRYPTION_KEY || null,

  tradingMode: startInLive ? 'live' : configuredTradingMode,
  liveTradingEnabled: bool(env.KARNA_LIVE_TRADING_ENABLED, false),
  startInLive,
  liveConfirmationPhrase: 'LIVE TRADE',
  defaultStartingCapital: num(env.KARNA_DEFAULT_STARTING_CAPITAL, 6500),

  marketOpen: env.KARNA_MARKET_OPEN || '09:15',
  marketClose: env.KARNA_MARKET_CLOSE || '15:30',
  marketHolidays: (env.KARNA_MARKET_HOLIDAYS || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean),
  noTradeBefore: env.KARNA_NO_TRADE_BEFORE || '10:00',
  noTradeAfter: env.KARNA_NO_TRADE_AFTER || '15:00',
  maxTradesPerDay: num(env.KARNA_MAX_TRADES_PER_DAY, 2),

  // Market data thresholds (seconds).
  quoteLiveSeconds: num(env.KARNA_QUOTE_LIVE_SECONDS, 10),
  quoteDelayedSeconds: num(env.KARNA_QUOTE_DELAYED_SECONDS, 60),
  candleFreshSeconds: num(env.KARNA_CANDLE_FRESH_SECONDS, 600),
  optionCandleFreshSeconds: num(env.KARNA_OPTION_CANDLE_FRESH_SECONDS, num(env.KARNA_CANDLE_FRESH_SECONDS, 600)),
  // Configurable option contract selection filters. A premium band is optional
  // (0 = no fixed band). By default only affordability decides the upper limit:
  // the selected contract must fit the available capital in one lot.
  optionMinPremium: num(env.KARNA_OPTION_MIN_PREMIUM, 0),
  optionMaxPremium: num(env.KARNA_OPTION_MAX_PREMIUM, 0),
  optionMaxOtmPct: num(env.KARNA_OPTION_MAX_OTM_PCT, 1),
  optionMaxBreakevenMovePct: num(env.KARNA_OPTION_MAX_BREAKEVEN_MOVE_PCT, 2.0),
  optionMinDaysToExpiry: num(env.KARNA_OPTION_MIN_DAYS_TO_EXPIRY, 0),
  optionMinAbsDelta: num(env.KARNA_OPTION_MIN_ABS_DELTA, 0.25),
  optionMaxAbsDelta: num(env.KARNA_OPTION_MAX_ABS_DELTA, 0.85),
  optionMaxSpreadPct: num(env.KARNA_OPTION_MAX_SPREAD_PCT, 2),
  optionMinVolume: num(env.KARNA_OPTION_MIN_VOLUME, 500),
  optionMinOpenInterest: num(env.KARNA_OPTION_MIN_OPEN_INTEREST, 500),
  // Risk-aware entry and exit rules (defaults; risk_limits is authoritative).
  stopAtrMultiplier: num(env.KARNA_STOP_ATR_MULTIPLIER, 1.5),
  stopAtrMaxPct: num(env.KARNA_STOP_ATR_MAX_PCT, 20),
  breakevenActivationPct: num(env.KARNA_BREAKEVEN_ACTIVATION_PCT, 8),
  entrySpikeAtrMultiple: num(env.KARNA_ENTRY_SPIKE_ATR_MULTIPLE, 2),
  entrySpikePullbackPct: num(env.KARNA_ENTRY_SPIKE_PULLBACK_PCT, 3),
  // Hard lookback gate: option contracts need this many genuine 5m candles.
  optionCandleLookback: 40,
  niftyCandleLookback: 40,
  candleInterval: 'FIVE_MINUTE',
  candleMinutes: 5,

  feedAutostart: bool(env.KARNA_FEED_AUTOSTART, true),
  agentAutostart: bool(env.KARNA_AGENT_AUTOSTART, true),
  schedulerTickMs: num(env.KARNA_SCHEDULER_TICK_SECONDS, 5) * 1000,
  agentCycleMs: num(env.KARNA_AGENT_CYCLE_SECONDS, 30) * 1000,
  postMarketAuto: bool(env.KARNA_POST_MARKET_AUTORUN, true),
  postMarketAutoTime: env.KARNA_POST_MARKET_AUTO_TIME || '15:45',
};

export function assertSafeConfig() {
  if (config.environment === 'production' && config.tradingMode === 'live' && !config.liveTradingEnabled) {
    throw new Error('Production live mode requested while KARNA_LIVE_TRADING_ENABLED is false.');
  }
  if (config.startInLive && !config.liveTradingEnabled) {
    throw new Error('KARNA_START_IN_LIVE=true requires KARNA_LIVE_TRADING_ENABLED=true.');
  }
}
