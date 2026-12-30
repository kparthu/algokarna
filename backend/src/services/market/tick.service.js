import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { config, BACKEND_DIR } from '../../config.js';
import { query } from '../../db.js';
import { bucketStart } from '../../lib/time.js';
import { validateTick, validateCandle, classifyQuote } from './freshness.service.js';
import { logEvent } from '../audit.service.js';
import { isMaintenanceLocked, beginGuardedTask } from '../maintenance.service.js';

// In-memory live state. Rebuilt from live feed after restart; persisted in DB too.
const latestQuotes = new Map(); // token -> normalized quote
const builders = new Map(); // `${token}:${interval}` -> candle builder
const seenTicks = new Map(); // token -> last {ts, ltp, receivedMs}
const tickQueue = [];
const lastKnownQuotes = new Map(); // token -> newest quote ever seen
let flushTimer = null;
const BUILDERS_FILE = path.join(BACKEND_DIR, 'logs', 'live-candle-builders.json');

export function normalizeTick(raw) {
  const received = raw.receivedTimestamp ? new Date(raw.receivedTimestamp) : new Date();
  const exchange = raw.exchangeTimestamp ? new Date(raw.exchangeTimestamp) : received;
  return {
    instrumentToken: Number(raw.instrumentToken),
    symbol: raw.symbol ?? null,
    exchange: raw.exchange ?? 'NSE',
    expiry: raw.expiry ?? null,
    strike: raw.strike == null ? null : Number(raw.strike),
    optionType: raw.optionType ?? null,
    ltp: Number(raw.ltp),
    bid: raw.bid == null ? null : Number(raw.bid),
    ask: raw.ask == null ? null : Number(raw.ask),
    volume: raw.volume == null ? null : Number(raw.volume),
    openInterest: raw.openInterest == null ? null : Number(raw.openInterest),
    exchangeTimestamp: exchange.toISOString(),
    receivedTimestamp: received.toISOString(),
    source: raw.source ?? 'angel_one_ws',
    qualityStatus: raw.qualityStatus ?? 'FRESH',
    raw: raw.raw ?? null,
  };
}

export function processTick(raw) {
  const tick = normalizeTick(raw);
  const validation = validateTick(tick);
  if (!validation.valid) {
    return { accepted: false, reason: validation.reason };
  }
  const last = seenTicks.get(tick.instrumentToken);
  if (last && last.receivedMs === new Date(tick.receivedTimestamp).getTime() && last.exchangeMs === new Date(tick.exchangeTimestamp).getTime() && last.ltp === tick.ltp) {
    return { accepted: false, duplicate: true, reason: 'Duplicate tick.' };
  }
  seenTicks.set(tick.instrumentToken, {
    receivedMs: new Date(tick.receivedTimestamp).getTime(),
    exchangeMs: new Date(tick.exchangeTimestamp).getTime(),
    ltp: tick.ltp,
  });

  const quality = classifyQuote(tick.exchangeTimestamp, tick.receivedTimestamp);
  tick.qualityStatus = quality.status;
  const previous = latestQuotes.get(tick.instrumentToken);
  tick.previousClose = previous?.ltp ?? null;
  tick.changeInOpenInterest = previous?.openInterest != null && tick.openInterest != null
    ? tick.openInterest - previous.openInterest
    : null;
  latestQuotes.set(tick.instrumentToken, tick);

  tickQueue.push(tick);
  if (!flushTimer) {
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void flushTickQueue();
    }, 1000);
    flushTimer.unref?.();
  }
  updateBuilder(tick);
  return { accepted: true, tick };
}

// Store a quote fetched over REST (option chain refresh, spot poll).
// It has the same shape as a tick, but it is not a WebSocket tick.
export function injectQuote(raw) {
  const tick = normalizeTick(raw);
  const validation = validateTick(tick);
  if (!validation.valid) {
    return { accepted: false, reason: validation.reason };
  }
  const quality = classifyQuote(tick.exchangeTimestamp, tick.receivedTimestamp);
  tick.qualityStatus = quality.status;
  const previous = latestQuotes.get(tick.instrumentToken) ?? lastKnownQuotes.get(tick.instrumentToken);
  tick.previousClose = previous?.ltp ?? null;
  tick.changeInOpenInterest = previous?.openInterest != null && tick.openInterest != null
    ? tick.openInterest - previous.openInterest
    : null;
  latestQuotes.set(tick.instrumentToken, tick);
  lastKnownQuotes.set(tick.instrumentToken, tick);

  tickQueue.push(tick);
  if (!flushTimer) {
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void flushTickQueue();
    }, 1000);
    flushTimer.unref?.();
  }
  updateBuilder(tick);
  return { accepted: true, tick };
}

function scheduleFlushRetry() {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushTickQueue();
  }, 1000);
  flushTimer.unref?.();
}

export async function flushTickQueue() {
  if (!tickQueue.length) return 0;
  if (isMaintenanceLocked()) {
    // Keep the queue intact and retry after the restore finishes.
    scheduleFlushRetry();
    return 0;
  }
  const done = beginGuardedTask();
  try {
    if (isMaintenanceLocked()) {
      scheduleFlushRetry();
      return 0;
    }
    const batch = tickQueue.splice(0, 500);
    const cols = batch.length;
    const placeholders = [];
    const finalParams = [];
    for (let i = 0; i < cols; i += 1) {
      const t = batch[i];
      const b = i * 16;
      placeholders.push(`(${Array.from({ length: 16 }, (_, k) => `$${b + k + 1}`).join(',')})`);
      finalParams.push(
        t.instrumentToken, t.symbol, t.exchange, t.expiry, t.strike, t.optionType, t.ltp, t.bid, t.ask,
        t.volume, t.openInterest, t.exchangeTimestamp, t.receivedTimestamp, t.source, t.qualityStatus, JSON.stringify(t.raw),
      );
    }
    try {
      await query(
        `INSERT INTO ticks (instrument_token, symbol, exchange, expiry, strike, option_type, ltp, bid, ask, volume, open_interest, exchange_timestamp, received_timestamp, source, quality_status, raw)
         VALUES ${placeholders.join(',')}`,
        finalParams,
      );
    } catch (error) {
      console.error('[ticks] batch insert failed:', error.message);
    }
    return batch.length;
  } finally {
    done();
  }
}

function updateBuilder(tick) {
  const interval = config.candleInterval;
  const key = `${tick.instrumentToken}:${interval}`;
  const ts = bucketStart(new Date(tick.exchangeTimestamp), config.candleMinutes);
  const tsIso = ts.toISOString();
  let builder = builders.get(key);
  if (!builder) {
    builders.set(key, {
      instrumentToken: tick.instrumentToken,
      interval,
      ts,
      open: tick.ltp,
      high: tick.ltp,
      low: tick.ltp,
      close: tick.ltp,
      volume: tick.volume ?? 0,
      openInterest: tick.openInterest,
      source: 'live_ticks',
      firstTickAt: tick.exchangeTimestamp,
      lastTickAt: tick.exchangeTimestamp,
    });
    return;
  }
  if (builder.ts.toISOString() !== tsIso) {
    // Roll the finished bucket into a complete candle and start a new bucket.
    void finalizeBuilder(builder);
    builders.set(key, {
      instrumentToken: tick.instrumentToken,
      interval,
      ts,
      open: tick.ltp,
      high: tick.ltp,
      low: tick.ltp,
      close: tick.ltp,
      volume: tick.volume ?? 0,
      openInterest: tick.openInterest,
      source: 'live_ticks',
      firstTickAt: tick.exchangeTimestamp,
      lastTickAt: tick.exchangeTimestamp,
    });
    return;
  }
  builder.high = Math.max(builder.high, tick.ltp);
  builder.low = Math.min(builder.low, tick.ltp);
  builder.close = tick.ltp;
  if (tick.volume != null) builder.volume = Math.max(builder.volume ?? 0, tick.volume);
  if (tick.openInterest != null) builder.openInterest = tick.openInterest;
  builder.lastTickAt = tick.exchangeTimestamp;
}

// A live candle is complete only when ticks were observed from the start of the
// bucket and close to the end of it. A builder started mid-bucket is partial.
export function isBuilderComplete(builder) {
  if (!builder) return false;
  // A builder is complete only when its first tick is inside the bucket
  // (the bucket had real trades) and its last tick is at or before the
  // bucket end minus 15s. A bucket that never got a tick is not a real
  // candle and must never be filled with the last available price.
  if (builder.firstTickAt == null || builder.lastTickAt == null) return false;
  const bucketMs = builder.ts.getTime();
  const intervalMs = config.candleMinutes * 60_000;
  const firstMs = new Date(builder.firstTickAt).getTime();
  const lastMs = new Date(builder.lastTickAt).getTime();
  return firstMs <= bucketMs + 10_000 && lastMs >= bucketMs + intervalMs - 15_000;
}

export async function finalizeBuilder(builder) {
  if (!builder) return false;
  if (isMaintenanceLocked()) return false;
  const done = beginGuardedTask();
  try {
    if (isMaintenanceLocked()) return false;
    const complete = isBuilderComplete(builder);
    const candle = {
      instrumentToken: builder.instrumentToken,
      interval: builder.interval,
      ts: builder.ts,
      open: builder.open,
      high: builder.high,
      low: builder.low,
      close: builder.close,
      volume: builder.volume,
      openInterest: builder.openInterest,
    };
    const validation = validateCandle(candle);
    if (!validation.valid) {
      await logEvent('warn', 'candles', 'Rejected invalid live candle.', { candle, reason: validation.reason });
      return false;
    }
    if (complete) {
      await query(
        `INSERT INTO candles (instrument_token, interval, ts, open, high, low, close, volume, open_interest, source, is_complete, quality_status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'live_ticks',true,'VALID')
         ON CONFLICT (instrument_token, interval, ts) DO UPDATE SET
           high = GREATEST(candles.high, EXCLUDED.high),
           low = LEAST(candles.low, EXCLUDED.low),
           close = EXCLUDED.close,
           volume = GREATEST(candles.volume, EXCLUDED.volume),
           open_interest = COALESCE(EXCLUDED.open_interest, candles.open_interest),
           quality_status = 'VALID'
         WHERE candles.source = 'live_ticks' AND candles.is_complete = false`,
        [
          candle.instrumentToken, candle.interval, candle.ts.toISOString(), candle.open, candle.high,
          candle.low, candle.close, candle.volume, candle.openInterest,
        ],
      ).catch(() => {});
    } else {
      // Keep partial candles for audit, but never as completed input data.
      await query(
        `INSERT INTO candles (instrument_token, interval, ts, open, high, low, close, volume, open_interest, source, is_complete, quality_status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'live_ticks',false,'INCOMPLETE')
         ON CONFLICT (instrument_token, interval, ts) DO NOTHING`,
        [
          candle.instrumentToken, candle.interval, candle.ts.toISOString(), candle.open, candle.high,
          candle.low, candle.close, candle.volume, candle.openInterest,
        ],
      ).catch(() => {});
    }
    return complete;
  } finally {
    done();
  }
}

// Roll any bucket whose window has ended even if no new tick arrived yet.
export async function flushExpiredCandles(now = new Date()) {
  const currentBucket = bucketStart(now, config.candleMinutes).getTime();
  const finalized = [];
  for (const [key, builder] of builders.entries()) {
    if (builder.ts.getTime() < currentBucket) {
      builders.delete(key);
      finalized.push(finalizeBuilder(builder));
    }
  }
  await Promise.all(finalized);
  return finalized.length;
}

export function getLatestQuote(token) {
  return latestQuotes.get(Number(token)) ?? null;
}

export function getLatestQuoteWithFreshness(token, now = new Date()) {
  const live = latestQuotes.get(Number(token)) ?? lastKnownQuotes.get(Number(token)) ?? null;
  if (live) {
    const freshness = classifyQuote(live.exchangeTimestamp, live.receivedTimestamp, now);
    return { quote: live, freshness, source: 'live' };
  }
  return { quote: null, freshness: { status: 'MISSING', ageSeconds: null, reason: 'No live quote received.' } };
}

// Active candle builders (diagnostics for the market status bar).
export function getActiveBuilders() {
  return [...builders.values()].map((builder) => ({
    instrument_token: builder.instrumentToken,
    interval: builder.interval,
    ts: builder.ts instanceof Date ? builder.ts.toISOString() : builder.ts,
    open: builder.open,
    high: builder.high,
    low: builder.low,
    close: builder.close,
    volume: builder.volume,
    open_interest: builder.openInterest ?? null,
    first_tick_at: builder.firstTickAt ?? null,
    last_tick_at: builder.lastTickAt ?? null,
    complete: isBuilderComplete(builder),
  }));
}

// Save active builders so a restart inside a 5-minute bucket does not lose the
// partial candle. The bucket completes from the saved state plus new ticks.
export function saveBuildersSnapshot() {
  try {
    const data = [...builders.values()].map((builder) => ({
      ...builder,
      ts: builder.ts instanceof Date ? builder.ts.toISOString() : builder.ts,
    }));
    mkdirSync(path.dirname(BUILDERS_FILE), { recursive: true });
    const tmp = `${BUILDERS_FILE}.tmp`;
    writeFileSync(tmp, JSON.stringify(data));
    renameSync(tmp, BUILDERS_FILE);
  } catch (error) {
    console.error('[candles] builder snapshot failed:', error.message);
  }
}

// Restore builders after a restart. A builder for the current bucket continues
// with new ticks. A finished bucket is finalized only when it has real ticks
// from its start and end, so no candle is invented.
export async function restoreBuilders(now = new Date()) {
  let saved = [];
  try {
    saved = JSON.parse(readFileSync(BUILDERS_FILE, 'utf8'));
    if (!Array.isArray(saved)) return 0;
  } catch {
    return 0;
  }
  const currentBucket = bucketStart(now, config.candleMinutes).getTime();
  let restored = 0;
  const ended = [];
  for (const raw of saved) {
    if (!raw || raw.instrumentToken == null || raw.ts == null) continue;
    const ts = new Date(raw.ts);
    if (!Number.isFinite(ts.getTime())) continue;
    const bucketMs = ts.getTime();
    if (bucketMs > currentBucket) continue;
    const builder = {
      instrumentToken: Number(raw.instrumentToken),
      interval: raw.interval || config.candleInterval,
      ts,
      open: Number(raw.open),
      high: Number(raw.high),
      low: Number(raw.low),
      close: Number(raw.close),
      volume: Number(raw.volume) || 0,
      openInterest: raw.openInterest == null ? null : Number(raw.openInterest),
      source: 'live_ticks',
      firstTickAt: raw.firstTickAt ?? null,
      lastTickAt: raw.lastTickAt ?? null,
    };
    if (bucketMs === currentBucket) {
      builders.set(`${builder.instrumentToken}:${builder.interval}`, builder);
      restored += 1;
    } else if (now.getTime() - bucketMs <= 60 * 60_000) {
      ended.push(builder);
    }
  }
  for (const builder of ended) {
    await finalizeBuilder(builder).catch(() => {});
  }
  return restored;
}

export function clearLiveState() {
  latestQuotes.clear();
  builders.clear();
  seenTicks.clear();
  tickQueue.length = 0;
}
