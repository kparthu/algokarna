import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeUnderlying } from '../src/services/analysis/regime.service.js';
import { generateSignal, conditionFromOption } from '../src/services/analysis/signal.service.js';
import { directionalRelationship, premiumImpliesNiftyDirection } from '../src/services/analysis/optionAnalysis.service.js';
import { makeCandles } from './helpers.js';

const now = new Date();

function nifty(direction) {
  return analyzeUnderlying(makeCandles({ count: 80, direction }), { now });
}

function option(side, { momentum, score = 70, status = 'READY', affordable = true, spread = 0.5 } = {}) {
  return {
    status,
    option_type: side,
    option_technical_score: score,
    option_momentum_pct: momentum,
    affordability: { status: affordable ? 'PASS' : 'FAIL', reason: affordable ? 'ok' : 'capital too low' },
    spread_pct: spread,
    blockers: status === 'READY' ? [] : ['Need 40 genuine 5-minute option candles; only 8 are stored.'],
    signal_relationship: directionalRelationship({
      niftyDirection: 'neutral', optionType: side, momentumPct: momentum,
    }).relationship,
    implied_nifty_direction: premiumImpliesNiftyDirection(side, momentum),
  };
}

test('Scenario 1: NIFTY bearish, CE falling, PE rising -> bearish confirmation and BUY_PE', () => {
  const n = nifty('down');
  assert.equal(n.direction, 'bearish');
  const ce = option('CE', { momentum: -2.1 });
  const pe = option('PE', { momentum: 3.4 });
  const signal = generateSignal({ niftyAnalysis: n, ceAnalysis: ce, peAnalysis: pe, expiry: '2026-12-22', now });
  assert.equal(signal.final_decision, 'BUY_PE');
  assert.equal(signal.selected_side, 'PE');
  assert.equal(signal.market_direction.includes('BEARISH'), true);
  assert.equal(signal.entry_eligibility, 'ELIGIBLE');
});

test('Scenario 2: NIFTY bullish, CE rising, PE falling -> bullish confirmation and BUY_CE', () => {
  const n = nifty('up');
  assert.equal(n.direction, 'bullish');
  const ce = option('CE', { momentum: 2.5 });
  const pe = option('PE', { momentum: -1.8 });
  const signal = generateSignal({ niftyAnalysis: n, ceAnalysis: ce, peAnalysis: pe, expiry: '2026-12-22', now });
  assert.equal(signal.final_decision, 'BUY_CE');
  assert.equal(signal.selected_side, 'CE');
});

test('Scenario 3: NIFTY bearish but PE falling -> NO_TRADE with measurable reason', () => {
  const n = nifty('down');
  const ce = option('CE', { momentum: 0.4 }); // CE rising against bearish NIFTY -> divergence/block
  const pe = option('PE', { momentum: -1.2 }); // PE falling despite bearish -> no confirmation
  const signal = generateSignal({ niftyAnalysis: n, ceAnalysis: ce, peAnalysis: pe, expiry: '2026-12-22', now });
  assert.equal(signal.final_decision, 'NO_TRADE');
  assert.equal(signal.entry_eligibility, 'BLOCKED');
  assert.ok(signal.reasons.some((reason) => /premium momentum is not positive/i.test(reason)));
});

test('Scenario 4: NIFTY bullish but CE falling -> NO_TRADE', () => {
  const n = nifty('up');
  const ce = option('CE', { momentum: -0.9 });
  const pe = option('PE', { momentum: -0.5 });
  const signal = generateSignal({ niftyAnalysis: n, ceAnalysis: ce, peAnalysis: pe, expiry: '2026-12-22', now });
  assert.equal(signal.final_decision, 'NO_TRADE');
  assert.ok(signal.reasons.some((reason) => /CE blocked/i.test(reason)));
});

test('Divergence table: underlying direction and option premium direction are kept separate', () => {
  assert.equal(directionalRelationship({ niftyDirection: 'bearish', optionType: 'PE', momentumPct: 3.1 }).relationship, 'BEARISH CONFIRMATION');
  assert.equal(directionalRelationship({ niftyDirection: 'bearish', optionType: 'CE', momentumPct: 2.1 }).relationship, 'CE PREMIUM DIVERGENCE');
  assert.equal(directionalRelationship({ niftyDirection: 'bullish', optionType: 'CE', momentumPct: 1.2 }).relationship, 'BULLISH CONFIRMATION');
  assert.equal(directionalRelationship({ niftyDirection: 'bullish', optionType: 'PE', momentumPct: 1.2 }).relationship, 'PE PREMIUM DIVERGENCE');
});

test('Insufficient NIFTY history yields INSUFFICIENT_DATA, not a forced signal', () => {
  const n = analyzeUnderlying(makeCandles({ count: 12 }), { now });
  assert.equal(n.status, 'INSUFFICIENT_DATA');
  assert.equal(n.direction, 'neutral');
});

test('A side without 40 candles is blocked with the exact candle count', () => {
  const n = nifty('up');
  const ce = conditionFromOption(option('CE', { momentum: 2, status: 'INSUFFICIENT_DATA' }), 'CE', n.direction);
  assert.equal(ce.eligible, undefined);
  assert.ok(ce.reasons[0].includes('40 genuine 5-minute option candles'));
});
