import { config } from '../../config.js';
import { many, one, query } from '../../db.js';
import { isMarketOpen, marketSessionState, todayIst, bucketStart } from '../../lib/time.js';
import { logEvent } from '../audit.service.js';
import { angelFeed } from '../broker/angel.feed.js';
import { brokerStatus } from '../broker/broker.service.js';
import {
  getNiftySpotInstrument,
  getCurrentExpiry,
  getOptionContracts,
  instrumentSummary,
  loadCache,
} from './instrument.service.js';
import {
  getLatestQuoteWithFreshness,
  flushExpiredCandles,
  getActiveBuilders,
  saveBuildersSnapshot,
  restoreBuilders,
} from './tick.service.js';
import {
  getStoredCandles,
  getCandleCoverage,
  fetchCandlesForInstrument,
  backfillCandles,
  candleStats,
  ANGEL_INTERVALS,
} from './candle.service.js';
import { refreshOptionQuotes, getStoredOptionChain, captureOptionChain } from './optionchain.service.js';
import { limiters } from '../broker/angel.client.js';
import { isMaintenanceLocked, beginGuardedTask } from '../maintenance.service.js';

const state = {
  feedDesired: false,
  lastQuoteSyncAt: null,
  lastQuoteSyncError: null,
  quotePollTimer: null,
  candleFlushTimer: null,
  builderSaveTimer: null,
  quoteSyncInFlight: false,
  lastQuoteAttemptAt: 0,
};

export function feedState() {
  const session = marketSessionState();
  if (!isMarketOpen() && !angelFeed.status().connected) return 'CLOSED';
  if (angelFeed.status().connected) return 'LIVE';
  if (state.feedDesired) return 'CONNECTING';
  return session === 'OPEN' ? 'STOPPED' : 'CLOSED';
}

export async function startFeed({ source = 'operator' } = {}) {
  state.feedDesired = true;
  const spot = await getNiftySpotInstrument();
  const expiry = await getCurrentExpiry();
  const contracts = expiry ? await getOptionContracts(expiry) : await getOptionContracts();
  const optionTokens = contracts.map((contract) => contract.instrument_token);
  const started = await angelFeed.start({ spotToken: spot.instrument_token, optionTokens });
  if (!started) {
    await logEvent('warn', 'feed', 'Feed start requested without a verified broker session.');
  } else {
    await logEvent('info', 'feed', `Market feed started (${source}).`);
  }
  return {
    ok: started,
    message: started
      ? `Feed started for NIFTY and ${optionTokens.length} option contracts.`
      : 'Feed requires a verified Angel One session. Connect the broker first.',
    feed: angelFeed.status(),
  };
}

export function stopFeed() {
  state.feedDesired = false;
  angelFeed.stop();
  return { ok: true, message: 'Market feed stopped.', feed: angelFeed.status() };
}

export async function syncLiveQuotes() {
  if (isMaintenanceLocked()) return { skipped: true, reason: 'Database maintenance is active.' };
  if (state.quoteSyncInFlight) return { skipped: true };
  if (!isMarketOpen()) return { skipped: true, reason: 'Market closed.' };
  // WebSocket ticks already drive live quotes and candles. REST quotes are a
  // throttled fallback used only while the stream is down.
  if (angelFeed.status().connected) return { skipped: true, reason: 'WebSocket feed is live.' };
  const nowMs = Date.now();
  if (nowMs - state.lastQuoteAttemptAt < 15_000) return { skipped: true, reason: 'Throttled fallback poll.' };
  state.lastQuoteAttemptAt = nowMs;
  state.quoteSyncInFlight = true;
  try {
    const result = await refreshOptionQuotes();
    state.lastQuoteSyncAt = new Date().toISOString();
    state.lastQuoteSyncError = result.ok ? null : result.error;
    return result;
  } finally {
    state.quoteSyncInFlight = false;
  }
}

// Market timer callbacks are tracked so a database restore can wait for an
// already-running write instead of racing with it.
async function runMarketTask(name, task) {
  if (isMaintenanceLocked()) return;
  const done = beginGuardedTask();
  try {
    await task();
  } catch (error) {
    console.error(`[market] ${name} error:`, error.message);
  } finally {
    done();
  }
}

export function startMarketTimers() {
  if (state.quotePollTimer) return;
  // Continue any 5-minute candle that was in progress before a restart.
  void restoreBuilders();
  // REST quote polling keeps quotes and the live candle builder alive even when
  // the WebSocket stream is unavailable. Only real broker quotes are used.
  state.quotePollTimer = setInterval(() => {
    void runMarketTask('quote poll', async () => {
      await Promise.all([syncLiveQuotes(), flushExpiredCandles()]);
    });
  }, 3000);
  state.quotePollTimer.unref?.();
  state.candleFlushTimer = setInterval(() => {
    void runMarketTask('candle flush', () => flushExpiredCandles());
  }, 5000);
  state.candleFlushTimer.unref?.();
  // Persist active builders every second so a restart does not break the bucket.
  state.builderSaveTimer = setInterval(() => {
    void runMarketTask('builder snapshot', async () => {
      saveBuildersSnapshot();
    });
  }, 1000);
  state.builderSaveTimer.unref?.();
}

export function stopMarketTimers() {
  if (!isMaintenanceLocked()) saveBuildersSnapshot();
  if (state.quotePollTimer) clearInterval(state.quotePollTimer);
  if (state.candleFlushTimer) clearInterval(state.candleFlushTimer);
  if (state.builderSaveTimer) clearInterval(state.builderSaveTimer);
  state.quotePollTimer = null;
  state.candleFlushTimer = null;
  state.builderSaveTimer = null;
}

export async function getMarketStatus() {
  const broker = await brokerStatus();
  const instruments = await instrumentSummary();
  const spot = await getNiftySpotInstrument();
  const spotLive = getLatestQuoteWithFreshness(spot.instrument_token);
  return {
    session: marketSessionState(),
    market_open: isMarketOpen(),
    timezone: config.timezone,
    trading_day: todayIst(),
    feed_state: feedState(),
    feed: angelFeed.status(),
    broker_connected: broker.state === 'connected',
    broker_state: broker.state,
    instruments,
    expiry: instruments.current_expiry,
    spot: spotLive.quote?.ltp ?? null,
    spot_freshness: spotLive.freshness,
    spot_exchange_timestamp: spotLive.quote?.exchangeTimestamp ?? null,
    last_quote_sync_at: state.lastQuoteSyncAt,
    last_quote_sync_error: state.lastQuoteSyncError,
    active_live_candles: getActiveBuilders().length,
    candle_interval: config.candleInterval,
    candle_lookback_required: config.optionCandleLookback,
    live_trading_enabled: config.liveTradingEnabled,
    mode: config.tradingMode,
  };
}

export async function getContractsReport(expiry = null) {
  const targetExpiry = expiry || (await getCurrentExpiry());
  const contracts = await getOptionContracts(targetExpiry);
  const rows = [];
  for (const contract of contracts) {
    const quote = getLatestQuoteWithFreshness(contract.instrument_token);
    const coverage = await getCandleCoverage(contract.instrument_token, config.candleInterval);
    rows.push({
      ...contract,
      ltp: quote.quote?.ltp ?? null,
      bid: quote.quote?.bid ?? null,
      ask: quote.quote?.ask ?? null,
      volume: quote.quote?.volume ?? null,
      open_interest: quote.quote?.openInterest ?? null,
      freshness: quote.freshness.status,
      quote_age_seconds: quote.freshness.ageSeconds,
      candle_count: coverage.count,
      last_candle_at: coverage.last_ts,
      required_candles: config.optionCandleLookback,
      candles_ready: coverage.count >= config.optionCandleLookback,
    });
  }
  return {
    underlying: 'NIFTY',
    expiry: targetExpiry,
    contracts: rows,
    count: rows.length,
    ce_count: rows.filter((row) => row.option_type === 'CE').length,
    pe_count: rows.filter((row) => row.option_type === 'PE').length,
  };
}

export async function getCandleContracts(interval = config.candleInterval) {
  const rows = await many(
    `SELECT c.instrument_token, i.symbol, i.expiry, i.strike, i.option_type,
            count(*)::int AS candles, max(c.ts) AS last_ts
       FROM candles c JOIN instruments i ON i.instrument_token = c.instrument_token
      WHERE c.interval = $1 AND c.is_complete = true
      GROUP BY c.instrument_token, i.symbol, i.expiry, i.strike, i.option_type
      ORDER BY candles DESC LIMIT 200`,
    [interval],
  );
  return { interval, contracts: rows };
}

export async function fetchAndStoreCandles({ instrumentToken, interval = config.candleInterval, days = 5 }) {
  if (!ANGEL_INTERVALS[interval]) {
    const error = new Error(`Unsupported interval: ${interval}`);
    error.status = 422;
    throw error;
  }
  const spot = await getNiftySpotInstrument();
  const token = Number(instrumentToken || spot.instrument_token);
  const result = await fetchCandlesForInstrument(token, interval, days);
  return {
    ...result,
    instrument_token: token,
    interval,
    coverage: await getCandleCoverage(token, interval),
  };
}

export async function getCandlePayload(interval = config.candleInterval, instrumentToken = 99926000) {
  const token = Number(instrumentToken || 99926000);
  const candles = await getStoredCandles(token, interval, 500);
  return {
    instrument_token: token,
    interval,
    count: candles.length,
    candles,
    coverage: await getCandleCoverage(token, interval),
  };
}

export async function getMarketsSummary() {
  return {
    status: await getMarketStatus(),
    option_chain: await getStoredOptionChain(),
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const backfillAttemptedDay = new Map();
const nextRepairAt = new Map();

// The latest 5-minute bucket that should already be closed and stored.
function latestClosedBucketStart(now = new Date()) {
  const intervalMs = config.candleMinutes * 60_000;
  return bucketStart(new Date(now.getTime() - intervalMs - 15_000), config.candleMinutes).getTime();
}

// A restart or a feed gap leaves the current bucket incomplete. Fetch genuine
// candles from Angel One for the NIFTY spot and near-ATM option contracts and
// replace those incomplete rows so the analysis is not blocked by stale data.
export async function repairRecentCandles({ limit = 5, now = new Date() } = {}) {
  const expiry = await getCurrentExpiry();
  if (!expiry) return { attempted: 0, repaired: 0, error: null };
  const contracts = await getOptionContracts(expiry);
  const spotInst = await getNiftySpotInstrument();
  const spot = getLatestQuoteWithFreshness(spotInst.instrument_token, now).quote?.ltp ?? null;
  if (spot == null) return { attempted: 0, repaired: 0, error: 'NIFTY spot quote is unavailable.' };
  const expectedLatest = latestClosedBucketStart(now);
  // Only near-ATM strikes (within 2% of spot) can be traded from this range.
  const near = contracts
    .filter((contract) => {
      const strike = Number(contract.strike);
      return Number.isFinite(strike) && strike > 0 && (Math.abs(strike - spot) / spot) * 100 <= 2;
    })
    .sort((a, b) => Math.abs(Number(a.strike) - spot) - Math.abs(Number(b.strike) - spot))
    .map((contract) => ({ token: contract.instrument_token, exchange: 'NFO', symbol: contract.symbol }));
  const targets = [{ token: spotInst.instrument_token, exchange: 'NSE', symbol: 'NIFTY' }, ...near];
  let attempted = 0;
  let repaired = 0;
  for (const target of targets) {
    if (attempted >= limit) break;
    const stats = await candleStats(target.token, config.candleInterval, config.optionCandleLookback);
    const lastMs = stats.last_ts ? new Date(stats.last_ts).getTime() : 0;
    if (lastMs >= expectedLatest) continue;
    if (now.getTime() < (nextRepairAt.get(target.token) ?? 0)) continue;
    const slot = limiters.historical.canRequest();
    if (!slot.allowed) {
      if (slot.waitMs > 15_000) {
        return { attempted, repaired, error: `Historical rate limiter cooldown active for ${Math.ceil(slot.waitMs / 1000)}s.`, rateLimited: true };
      }
      await sleep(slot.waitMs + 100);
    }
    const result = await backfillCandles({
      instrumentToken: target.token,
      exchange: target.exchange,
      interval: config.candleInterval,
      days: 1,
      symbol: target.symbol,
    });
    attempted += 1;
    if (result.ok && result.inserted > 0) repaired += 1;
    if (result.rateLimited) return { attempted, repaired, error: result.error, rateLimited: true };
    // A liquid near-ATM contract repairs on the next run if a new gap appears.
    // A contract with no new broker candle waits longer before another attempt.
    nextRepairAt.set(target.token, now.getTime() + (result.ok && result.inserted > 0 ? 30_000 : 10 * 60_000));
  }
  return { attempted, repaired, error: null };
}

export async function backfillMissingOptionCandles(limit = 1) {
  const expiry = await getCurrentExpiry();
  if (!expiry) return { attempted: 0, ready: [] };
  const contracts = await getOptionContracts(expiry);
  const today = todayIst();
  // Start with strikes nearest the live NIFTY spot. These are the liquid
  // contracts that enter the trading shortlist first.
  const spotInst = await getNiftySpotInstrument();
  const spot = getLatestQuoteWithFreshness(spotInst.instrument_token).quote?.ltp ?? null;
  // Only backfill strikes near spot (within 5%). Far strikes cannot be traded
  // with the configured suitability filters, have almost no traded candles and
  // would waste the historical rate budget.
  const nearSpot = spot
    ? contracts.filter((contract) => {
      const strike = Number(contract.strike);
      return Number.isFinite(strike) && strike > 0 && (Math.abs(strike - spot) / spot) * 100 <= 5;
    })
    : contracts;
  const ordered = spot
    ? [...nearSpot].sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot))
    : nearSpot;
  let attempted = 0;
  for (const contract of ordered) {
    if (attempted >= limit) break;
    const stats = await candleStats(contract.instrument_token, config.candleInterval, config.optionCandleLookback);
    if (stats.sufficient) continue;
    // Try each contract at most once per day. Illiquid far strikes can have
    // fewer than 40 traded candles in 5 days (some have none); retrying them
    // every cycle would waste the rate budget and starve other contracts.
    if (backfillAttemptedDay.get(contract.instrument_token) === today) continue;
    let result = null;
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const slot = limiters.historical.canRequest();
      if (!slot.allowed) {
        if (slot.waitMs > 15_000) {
          return { attempted, error: `Historical rate limiter cooldown active for ${Math.ceil(slot.waitMs / 1000)}s.`, rateLimited: true };
        }
        await sleep(slot.waitMs + 100);
      }
      result = await backfillCandles({
        instrumentToken: contract.instrument_token,
        exchange: 'NFO',
        interval: config.candleInterval,
        days: 5,
        symbol: contract.symbol,
      });
      if (!result.rateLimited) break;
      // Angel One returns random 403 rate-limit replies. Pause, then retry
      // the same contract a few times before moving on.
      await sleep(4000 + attempt * 1500);
    }
    attempted += 1;
    if (result.rateLimited) return { attempted, error: result.error, rateLimited: true };
    backfillAttemptedDay.set(contract.instrument_token, today);
    if (!result.ok) return { attempted, error: result.error, rateLimited: false };
  }
  return { attempted, error: null };
}

export { loadCache, captureOptionChain, getStoredOptionChain, refreshOptionQuotes };
