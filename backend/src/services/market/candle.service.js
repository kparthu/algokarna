import { config } from '../../config.js';
import { query, many } from '../../db.js';
import { validateCandle } from './freshness.service.js';
import { ensureSession, getCredentialsDecrypted } from '../broker/broker.service.js';
import * as angel from '../broker/angel.client.js';
import { logEvent } from '../audit.service.js';
import { istParts } from '../../lib/time.js';

export const ANGEL_INTERVALS = {
  ONE_MINUTE: 1,
  THREE_MINUTE: 3,
  FIVE_MINUTE: 5,
  TEN_MINUTE: 10,
  FIFTEEN_MINUTE: 15,
  THIRTY_MINUTE: 30,
  ONE_HOUR: 60,
  ONE_DAY: 1440,
};

function mapRow(row) {
  return {
    ts: new Date(row.ts).toISOString(),
    open: Number(row.open),
    high: Number(row.high),
    low: Number(row.low),
    close: Number(row.close),
    volume: Number(row.volume) || 0,
    open_interest: row.open_interest == null ? null : Number(row.open_interest),
    source: row.source,
    is_complete: row.is_complete,
  };
}

export async function getStoredCandles(instrumentToken, interval = config.candleInterval, limit = 500) {
  const rows = await many(
    `SELECT * FROM (
       SELECT * FROM candles
        WHERE instrument_token = $1 AND interval = $2 AND is_complete = true
        ORDER BY ts DESC
        LIMIT $3
     ) recent ORDER BY ts ASC`,
    [instrumentToken, interval, limit],
  );
  return rows.map(mapRow);
}

export async function getCandleCoverage(instrumentToken, interval = config.candleInterval) {
  const rows = await many(
    `SELECT count(*)::int AS count, min(ts) AS first_ts, max(ts) AS last_ts
       FROM candles WHERE instrument_token = $1 AND interval = $2 AND is_complete = true`,
    [instrumentToken, interval],
  );
  const row = rows[0];
  return {
    instrument_token: Number(instrumentToken),
    interval,
    count: row?.count ?? 0,
    first_ts: row?.first_ts ?? null,
    last_ts: row?.last_ts ?? null,
  };
}

export async function insertCandles(instrumentToken, interval, candles, source = 'angel_one') {
  let inserted = 0;
  let rejected = 0;
  let skipped = 0;
  const intervalMs = (ANGEL_INTERVALS[interval] || 5) * 60_000;
  for (const candle of candles) {
    const normalized = {
      instrumentToken: Number(instrumentToken),
      interval,
      ts: new Date(candle.ts),
      open: Number(candle.open),
      high: Number(candle.high),
      low: Number(candle.low),
      close: Number(candle.close),
      volume: Number(candle.volume) || 0,
      openInterest: candle.openInterest == null ? null : Number(candle.openInterest),
    };
    const validation = validateCandle(normalized);
    if (!validation.valid) {
      rejected += 1;
      continue;
    }
    // Never store a candle whose time bucket has not ended yet. Historical
    // responses include the forming bucket; the live builder owns that bucket.
    if (normalized.ts.getTime() + intervalMs > Date.now()) {
      skipped += 1;
      continue;
    }
    // Broker history can replace an incomplete live candle (for example a
    // bucket broken by a restart). Complete candles are never overwritten.
    const result = await query(
      `INSERT INTO candles (instrument_token, interval, ts, open, high, low, close, volume, open_interest, source, is_complete, quality_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,true,'VALID')
       ON CONFLICT (instrument_token, interval, ts) DO UPDATE SET
         open = EXCLUDED.open,
         high = EXCLUDED.high,
         low = EXCLUDED.low,
         close = EXCLUDED.close,
         volume = EXCLUDED.volume,
         open_interest = COALESCE(EXCLUDED.open_interest, candles.open_interest),
         source = EXCLUDED.source,
         is_complete = true,
         quality_status = 'VALID'
       WHERE candles.is_complete = false`,
      [
        normalized.instrumentToken, normalized.interval, normalized.ts.toISOString(),
        normalized.open, normalized.high, normalized.low, normalized.close,
        normalized.volume, normalized.openInterest, source,
      ],
    );
    inserted += result.rowCount;
  }
  return { inserted, rejected, skipped };
}

export function formatAngelTime(date) {
  const p = istParts(date);
  return `${p.year}-${p.month}-${p.day} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

export async function backfillCandles({ instrumentToken, exchange, interval = config.candleInterval, days = 5, symbol = null }) {
  if (!ANGEL_INTERVALS[interval]) throw new Error(`Unsupported interval: ${interval}`);
  // Options trade on NFO; the NIFTY index uses NSE.
  const resolvedExchange = exchange === 'NFO' || exchange === 'NSE-FO' ? 'NFO' : 'NSE';
  const session = await ensureSession();
  if (!session) {
    return { ok: false, error: 'No verified Angel One session; historical fetch skipped.' };
  }
  const cred = await getCredentialsDecrypted();
  if (!cred) return { ok: false, error: 'Broker credentials unavailable.' };
  const to = new Date();
  const from = new Date(to.getTime() - days * 24 * 3600_000);
  try {
    const candles = await angel.getCandles({
      apiKey: cred.api_key,
      jwt: session.jwt,
      clientId: cred.client_id,
      exchange: resolvedExchange,
      symbolToken: instrumentToken,
      interval,
      from: formatAngelTime(from),
      to: formatAngelTime(to),
    });
    const stored = await insertCandles(instrumentToken, interval, candles, 'angel_one');
    return {
      ok: true,
      fetched: candles.length,
      inserted: stored.inserted,
      rejected: stored.rejected,
      skipped: stored.skipped,
      symbol,
      error: null,
    };
  } catch (error) {
    return { ok: false, fetched: 0, inserted: 0, error: error.message, rateLimited: Boolean(error.rateLimited) };
  }
}

export async function fetchCandlesForInstrument(instrumentToken, interval = config.candleInterval, days = 5) {
  const loaded = await many(`SELECT instrument_type, segment, symbol FROM instruments WHERE instrument_token = $1`, [instrumentToken]);
  const isOption = loaded[0]?.instrument_type === 'OPTIDX' || loaded[0]?.segment === 'NSE-FO';
  const exchange = isOption ? 'NFO' : 'NSE';
  return backfillCandles({ instrumentToken, exchange, interval, days, symbol: loaded[0]?.symbol });
}

export async function candleStats(instrumentToken, interval = config.candleInterval, required = config.optionCandleLookback) {
  const coverage = await getCandleCoverage(instrumentToken, interval);
  return {
    ...coverage,
    required,
    sufficient: coverage.count >= required,
    missing: Math.max(0, required - coverage.count),
  };
}

export async function recordIndicatorSnapshot(instrumentToken, interval, ts, indicators) {
  const entries = Object.entries(indicators).filter(([, value]) => value != null && Number.isFinite(Number(value)));
  for (const [name, value] of entries) {
    await query(
      `INSERT INTO indicator_snapshots (instrument_token, interval, ts, name, value, quality_status)
       VALUES ($1,$2,$3,$4,$5,'CALCULATED')
       ON CONFLICT (instrument_token, interval, ts, name) DO UPDATE SET value = EXCLUDED.value`,
      [instrumentToken, interval, new Date(ts).toISOString(), name, Number(value)],
    ).catch(() => {});
  }
}

export async function logCandleError(message, detail) {
  await logEvent('warn', 'candles', message, detail);
}
