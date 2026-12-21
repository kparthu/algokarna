// Backfill real Angel One historical candles for the NIFTY index and every
// current-expiry NIFTY option contract. Only stores data that Angel One
// returns. Never creates candles locally.
import { config } from '../config.js';
import { closePool } from '../db.js';
import { getCurrentExpiry, getOptionContracts, getNiftySpotInstrument } from '../services/market/instrument.service.js';
import { candleStats, backfillCandles, fetchCandlesForInstrument } from '../services/market/candle.service.js';
import { limiters } from '../services/broker/angel.client.js';

const daysArg = Number(process.argv[2] || 5);
// Angel One rejects a 10-day FIVE_MINUTE request with HTTP 400. Keep it to 5.
const days = Number.isFinite(daysArg) && daysArg > 0 ? Math.min(daysArg, 5) : 5;
const required = config.optionCandleLookback;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForLimiter(limiter) {
  for (;;) {
    const slot = limiter.canRequest();
    if (slot.allowed) return;
    await sleep(Math.min(Math.max(slot.waitMs, 500), 5000));
  }
}

async function runOne(label, task) {
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    await waitForLimiter(limiters.historical);
    const result = await task();
    if (result.ok) return result;
    if (result.rateLimited) {
      const waitMs = limiters.historical.canRequest().waitMs;
      console.log(`[backfill] ${label}: rate limited, waiting ${Math.ceil(waitMs / 1000)}s (attempt ${attempt})`);
      await sleep(Math.max(waitMs, 1000) + 1000);
      continue;
    }
    return result;
  }
  return { ok: false, error: 'Too many rate limit retries.' };
}

const spot = await getNiftySpotInstrument();
await waitForLimiter(limiters.historical);
const spotRes = await fetchCandlesForInstrument(spot.instrument_token, config.candleInterval, days);
console.log(`[backfill] NIFTY spot:`, JSON.stringify(spotRes));

const expiry = await getCurrentExpiry();
const contracts = expiry ? await getOptionContracts(expiry) : [];
console.log(`[backfill] expiry ${expiry}: ${contracts.length} option contracts, need ${required} candles each`);

let done = 0;
let skipped = 0;
let failed = 0;
let inserted = 0;

for (const contract of contracts) {
  const stats = await candleStats(contract.instrument_token, config.candleInterval, required);
  if (stats.sufficient) {
    skipped += 1;
    continue;
  }
  const result = await runOne(contract.symbol, () => backfillCandles({
    instrumentToken: contract.instrument_token,
    exchange: 'NFO',
    interval: config.candleInterval,
    days,
    symbol: contract.symbol,
  }));
  done += 1;
  if (result.ok) {
    inserted += result.inserted;
    if (done % 10 === 0 || done <= 3) {
      console.log(`[backfill] ${done}/${contracts.length - skipped} ${contract.symbol}: fetched=${result.fetched} inserted=${result.inserted}`);
    }
  } else {
    failed += 1;
    console.log(`[backfill] ${contract.symbol}: FAILED ${result.error}`);
  }
}

console.log(`[backfill] finished contracts=${contracts.length} skipped=${skipped} attempted=${done} inserted=${inserted} failed=${failed}`);
await closePool();
