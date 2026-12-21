import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeOptionContract, evaluateAffordability, directionalRelationship } from '../src/services/analysis/optionAnalysis.service.js';
import { evaluatePremiumRange, evaluateStrikeSuitability, evaluateLiquidity } from '../src/services/analysis/selection.service.js';
import { classifyQuote } from '../src/services/market/freshness.service.js';
import { estimateOptionCharges, maxAffordablePremium, roundTripCharges } from '../src/lib/charges.js';
import { makeCandles, makeContract, makeQuote } from './helpers.js';

const now = new Date();
const freshQuote = makeQuote({ bid: 119.5, ask: 120.5, exchangeTimestamp: now.toISOString(), receivedTimestamp: now.toISOString() });
const freshFreshness = classifyQuote(freshQuote.exchangeTimestamp, now, now);
const contract = makeContract({ strike: 24000, option_type: 'CE', lot_size: 65 });
const futureExpiry = new Date(now.getTime() + 5 * 86_400_000).toISOString().slice(0, 10);

// Candle freshness is enforced against the real clock, so fresh fixtures must
// end near the current time instead of a fixed past date.
function recentCandles(options = {}) {
  const count = options.count ?? 60;
  return makeCandles({ ...options, startTime: now.getTime() - count * 5 * 60_000 });
}

test('Scenario 5: fresh CE data is READY while stale PE data is blocked', () => {
  const candles = recentCandles({ count: 60, direction: 'up' });
  const ce = analyzeOptionContract({
    contract, candles, quote: freshQuote, freshness: freshFreshness, niftyDirection: 'bullish',
    now, affordability: { status: 'PASS' }, contractQuality: 80,
  });
  assert.equal(ce.status, 'READY');
  assert.equal(ce.blockers.length, 0);

  const staleTs = new Date(now.getTime() - 180_000).toISOString();
  const staleQuote = makeQuote({ bid: 80, ask: 81, exchangeTimestamp: staleTs, receivedTimestamp: staleTs });
  const peContract = makeContract({ option_type: 'PE', strike: 24000 });
  const pe = analyzeOptionContract({
    contract: peContract, candles, quote: staleQuote,
    freshness: classifyQuote(staleTs, staleTs, now), niftyDirection: 'bearish', now,
    affordability: { status: 'PASS' }, contractQuality: 60,
  });
  assert.equal(pe.status, 'STALE_DATA');
  assert.ok(pe.blockers.some((b) => /stale/i.test(b)));
});

test('Scenario 6: fresh PE data is READY while missing CE quote is blocked', () => {
  const candles = recentCandles({ count: 60, direction: 'up' });
  const pe = analyzeOptionContract({
    contract: makeContract({ option_type: 'PE' }), candles, quote: makeQuote({ bid: 79.5, ask: 80.5 }),
    freshness: freshFreshness, niftyDirection: 'bearish', now,
    affordability: { status: 'PASS' }, contractQuality: 70,
  });
  assert.equal(pe.status, 'READY');

  const ce = analyzeOptionContract({
    contract, candles, quote: null,
    freshness: { status: 'MISSING', ageSeconds: null, reason: 'No live quote received.' },
    niftyDirection: 'bearish', now, affordability: { status: 'PASS' }, contractQuality: 0,
  });
  assert.equal(ce.status, 'STALE_DATA');
  assert.ok(ce.blockers.some((b) => /quote is missing/i.test(b)));
});

test('Scenario 10: fewer than 40 candles is INSUFFICIENT_DATA and never marked complete', () => {
  const candles = recentCandles({ count: 8, direction: 'up' });
  const result = analyzeOptionContract({
    contract, candles, quote: freshQuote, freshness: freshFreshness, niftyDirection: 'bullish',
    now, affordability: { status: 'PASS' }, contractQuality: 70,
  });
  assert.equal(result.status, 'INSUFFICIENT_DATA');
  assert.equal(result.candle_count, 8);
  assert.equal(result.required_candle_count, 40);
  assert.ok(result.blockers[0].includes('Need 40 genuine 5-minute option candles; only 8 are stored.'));
});

test('Scenario 13: invalid or wide bid-ask spread blocks the contract', () => {
  const candles = recentCandles({ count: 60, direction: 'up' });
  const wide = makeQuote({ bid: 100, ask: 130 });
  const wideResult = analyzeOptionContract({
    contract, candles, quote: wide, freshness: (() => {
      const ts = new Date().toISOString();
      return classifyQuote(ts, ts, new Date());
    })(), niftyDirection: 'bullish', now: new Date(),
    affordability: { status: 'PASS' }, contractQuality: 50,
  });
  assert.ok(wideResult.blockers.some((b) => /spread is too wide/i.test(b)));

  const inverted = makeQuote({ bid: 125, ask: 120 });
  const invertedResult = analyzeOptionContract({
    contract, candles, quote: inverted, freshness: freshFreshness, niftyDirection: 'bullish',
    now, affordability: { status: 'PASS' }, contractQuality: 50,
  });
  assert.ok(invertedResult.blockers.some((b) => /Bid is above ask/i.test(b)));
});

test('Scenario 12: insufficient capital fails affordability and cannot form a position plan', () => {
  const poor = evaluateAffordability({
    contract, quote: freshQuote, capital: 1000,
    charges: (entry, exit, qty) => roundTripCharges({ entryPremium: entry / qty, exitPremium: exit / qty, quantity: qty }),
  });
  assert.equal(poor.status, 'FAIL');
  assert.match(poor.reason, /available capital/i);

  const rich = evaluateAffordability({
    contract, quote: freshQuote, capital: 10000,
    charges: (entry, exit, qty) => roundTripCharges({ entryPremium: entry / qty, exitPremium: exit / qty, quantity: qty }),
  });
  assert.equal(rich.status, 'PASS');
  assert.equal(rich.quantity, 65);
  assert.equal(rich.lots, 1);
});

test('Charges are positive, scale with turnover and are included in affordability', () => {
  const small = estimateOptionCharges({ premium: 100, quantity: 65, side: 'BUY' });
  const large = estimateOptionCharges({ premium: 200, quantity: 65, side: 'BUY' });
  assert.ok(small > 0);
  assert.ok(large > small);
  const sell = estimateOptionCharges({ premium: 100, quantity: 65, side: 'SELL' });
  assert.ok(sell > 0);
  const max = maxAffordablePremium({ capital: 6500, lotSize: 65 });
  assert.ok(max > 80 && max < 100, `expected max premium near 95 for Rs 6500 / 65, got ${max}`);
});

test('Option technical score reflects premium trend and is transparent', () => {
  const up = recentCandles({ count: 80, direction: 'up' });
  const upResult = analyzeOptionContract({
    contract, candles: up, quote: freshQuote, freshness: freshFreshness, niftyDirection: 'bullish',
    now, affordability: { status: 'PASS' }, contractQuality: 80,
  });
  const down = recentCandles({ count: 80, direction: 'down' });
  const downResult = analyzeOptionContract({
    contract, candles: down, quote: freshQuote, freshness: freshFreshness, niftyDirection: 'bullish',
    now, affordability: { status: 'PASS' }, contractQuality: 80,
  });
  assert.ok(upResult.option_technical_score > downResult.option_technical_score);
  assert.ok(Array.isArray(upResult.supporting_signals));
  assert.ok(Array.isArray(upResult.conflicting_signals));
});

test('Stale option candles block the contract even when the quote is fresh', () => {
  const staleStart = now.getTime() - 1095 * 60_000 - 60 * 5 * 60_000;
  const staleCandles = makeCandles({ count: 60, direction: 'up', startTime: staleStart });
  const result = analyzeOptionContract({
    contract, candles: staleCandles, quote: freshQuote, freshness: freshFreshness, niftyDirection: 'bullish',
    now, affordability: { status: 'PASS' }, contractQuality: 90,
  });
  assert.equal(result.status, 'STALE_DATA');
  assert.ok(result.blockers.some((b) => /candle is stale/i.test(b)));
});

 test('Premium range filter has no fixed band by default and applies a band only when set', () => {
  // Default: no fixed band. Affordability is the premium limit.
  assert.equal(evaluatePremiumRange({ quote: makeQuote({ ask: 3.85, ltp: 3.85 }) }).ok, true);
  assert.equal(evaluatePremiumRange({ quote: makeQuote({ ask: 332.5, ltp: 332.5 }) }).ok, true);
  assert.equal(evaluatePremiumRange({ quote: makeQuote({ ask: 0, ltp: 0 }) }).ok, false);
  assert.equal(evaluatePremiumRange({ quote: null }).ok, false);
  // Optional band from the environment still works when both values are set.
  const limits = { minPremium: 90, maxPremium: 97 };
  assert.equal(evaluatePremiumRange({ quote: makeQuote({ ask: 3.85, ltp: 3.85 }), limits }).ok, false);
  assert.equal(evaluatePremiumRange({ quote: makeQuote({ ask: 90.5, ltp: 90.5 }), limits }).ok, true);
  assert.equal(evaluatePremiumRange({ quote: makeQuote({ ask: 97.5, ltp: 97.5 }), limits }).ok, false);
  assert.match(evaluatePremiumRange({ quote: makeQuote({ ask: 3.85 }), limits }).reasons[0], /configured range/i);
});

test('Strike suitability rejects deep OTM and prefers ATM/suitable ITM strikes', () => {
  const spot = 25482.2;
  const deepOtm = evaluateStrikeSuitability({
    side: 'CE', strike: 26800, spot, expiry: futureExpiry, now,
    quote: makeQuote({ ask: 3.85, ltp: 3.85 }),
  });
  assert.equal(deepOtm.ok, false);
  assert.ok(deepOtm.reasons.some((reason) => /out of the money/i.test(reason)));

  const nearAtm = evaluateStrikeSuitability({
    side: 'PE', strike: 25350, spot, expiry: futureExpiry, now,
    quote: makeQuote({ ask: 97, ltp: 97 }),
  });
  assert.equal(nearAtm.ok, true);
  assert.equal(nearAtm.moneyness, 'OTM');
  assert.ok(nearAtm.otm_pct < 1);

  const expired = evaluateStrikeSuitability({
    side: 'PE', strike: 25350, spot, expiry: '2020-01-01', now,
    quote: makeQuote({ ask: 97, ltp: 97 }),
  });
  assert.equal(expired.ok, false);
  assert.ok(expired.reasons.some((reason) => /expiry/i.test(reason)));
});

test('Liquidity filter rejects wide spreads and thin volume/open interest', () => {
  const wide = evaluateLiquidity({ quote: makeQuote({ bid: 90, ask: 95, volume: 50000, openInterest: 100000 }) });
  assert.equal(wide.ok, false);
  assert.ok(wide.reasons.some((reason) => /spread is too wide/i.test(reason)));

  const thin = evaluateLiquidity({ quote: makeQuote({ bid: 96.5, ask: 97, volume: 10, openInterest: 20 }) });
  assert.equal(thin.ok, false);
  assert.ok(thin.reasons.some((reason) => /volume/i.test(reason)));
  assert.ok(thin.reasons.some((reason) => /open interest/i.test(reason)));

  const good = evaluateLiquidity({ quote: makeQuote({ bid: 96.5, ask: 97, volume: 50000, openInterest: 100000 }) });
  assert.equal(good.ok, true);
});

test('Option delta is enforced only when the broker supplies it', () => {
  const spot = 25482.2;
  const lowDelta = evaluateStrikeSuitability({
    side: 'CE', strike: 25500, spot, expiry: futureExpiry, now,
    quote: makeQuote({ ask: 95, ltp: 95, delta: 0.12 }),
  });
  assert.equal(lowDelta.ok, false);
  assert.equal(lowDelta.delta_status, 'AVAILABLE');
  assert.ok(lowDelta.reasons.some((reason) => /delta/i.test(reason)));

  const noDelta = evaluateStrikeSuitability({
    side: 'CE', strike: 25500, spot, expiry: futureExpiry, now,
    quote: makeQuote({ ask: 95, ltp: 95 }),
  });
  assert.equal(noDelta.delta_status, 'UNAVAILABLE');
  assert.equal(noDelta.reasons.some((reason) => /delta/i.test(reason)), false);
});

test('Directional relationship never treats PE rising as bullish NIFTY', () => {
  assert.equal(directionalRelationship({ niftyDirection: 'bearish', optionType: 'PE', momentumPct: 2 }).implied, 'BEARISH');
  assert.equal(directionalRelationship({ niftyDirection: 'bearish', optionType: 'CE', momentumPct: 2 }).implied, 'BULLISH');
});
