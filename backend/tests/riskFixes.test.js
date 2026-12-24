import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPositionPlan, computeInitialStopLoss, remainingDailyLossBudget } from '../src/services/risk.service.js';
import { computeTrailingStop } from '../src/services/trailingStop.service.js';
import { evaluateExitIntelligence } from '../src/services/exitIntelligence.service.js';
import { evaluateEntrySpike, evaluateRiskFit, buildRejectionReasonList } from '../src/services/analysis/selection.service.js';

const limits = {
  capital: 10000,
  max_capital_per_trade: 10000,
  max_daily_loss: 1000,
  risk_budget: 1000,
  risk_per_trade_pct: 10,
  stop_loss_pct: 10,
  stop_atr_multiplier: 1.5,
  stop_atr_max_pct: 20,
  target_pct: 40,
  trailing_stop_pct: 25,
  trail_activation_pct: 10,
  breakeven_activation_pct: 8,
  trailing_mode: 'ratchet',
  slippage_pct: 0.25,
};

test('ATR stop is preferred when it fits; fixed stop is used when ATR stop exceeds the budget', () => {
  // Expensive chart contract: ATR stop risks too much, so the fixed 10% stop fits 1 lot.
  const chart = buildPositionPlan({ limits, entryPremium: 129.35, lotSize: 65, atr: 16.95, mode: 'paper' });
  assert.equal(chart.ok, true);
  assert.equal(chart.stop_basis, 'fixed_pct');
  assert.equal(chart.stop_loss, 116.42);
  assert.equal(chart.lots, 1);
  assert.ok(chart.max_risk <= 1000);

  // Cheap option: ATR widens the stop up to the 20% cap and 1 lot fits.
  const cheap = buildPositionPlan({ limits, entryPremium: 39.75, lotSize: 65, atr: 7.54, mode: 'paper' });
  assert.equal(cheap.ok, true);
  assert.equal(cheap.stop_basis, 'atr');
  assert.equal(cheap.stop_loss, 31.8);
  assert.equal(cheap.lots, 1);
  assert.ok(cheap.max_risk <= 1000);

  const stopInfo = computeInitialStopLoss({ premium: 39.75, limits, atr: 7.54 });
  assert.equal(stopInfo.fixed_stop, 35.78);
  assert.equal(stopInfo.atr_stop, 31.8);
});

test('Remaining daily loss budget limits new trade risk', () => {
  assert.equal(remainingDailyLossBudget({ max_daily_loss: 1000, day_pnl: -456.32 }), 543.68);
  assert.equal(remainingDailyLossBudget({ max_daily_loss: 1000, day_pnl: 250 }), 1000);

  const blocked = buildPositionPlan({
    limits, entryPremium: 39.75, lotSize: 65, atr: 7.54, mode: 'paper', remainingDailyLoss: 100,
  });
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason, /daily loss budget/);
  assert.match(blocked.reason, /risk budget/);
});

test('Breakeven arms before trail activation, then ratchet trail locks profit', () => {
  const base = {
    mode: 'ratchet', entry: 100, initialStop: 90, trailActivationPct: 10,
    breakevenActivationPct: 8, breakevenPrice: 100, trailingStopPct: 25,
  };
  const early = computeTrailingStop({ ...base, highest: 107 });
  assert.equal(early.changed, false);
  assert.equal(early.stop, 90);

  const breakeven = computeTrailingStop({ ...base, highest: 108 });
  assert.equal(breakeven.changed, true);
  assert.equal(breakeven.stop, 100);
  assert.equal(breakeven.mode, 'breakeven');

  const ratchet = computeTrailingStop({ ...base, highest: 110, activationPrice: 110, currentStop: 100 });
  assert.equal(ratchet.changed, true);
  assert.equal(ratchet.stop, 107.5);
});

test('Stop exit happens when price reaches the stop', () => {
  const now = new Date('2026-12-18T06:00:00.000Z');
  const position = {
    option_type: 'CE', entry_price: 100, stop_loss: 90, initial_stop_loss: 90,
    trailing_stop: null, target: 140, opened_at: '2026-12-18T05:50:00.000Z',
  };
  const exitLimits = { max_holding_minutes: 240, eod_exit_time: '15:05' };

  const wick = evaluateExitIntelligence({
    position, price: 89, now, limits: exitLimits, context: { lastCandleClose: 92 },
  });
  assert.equal(wick.reason, 'STOP_LOSS');

  const closedBelow = evaluateExitIntelligence({
    position, price: 89, now, limits: exitLimits, context: { lastCandleClose: 89.5 },
  });
  assert.equal(closedBelow.reason, 'STOP_LOSS');

  const deepBreach = evaluateExitIntelligence({
    position, price: 87, now, limits: exitLimits, context: { lastCandleClose: 92 },
  });
  assert.equal(deepBreach.reason, 'STOP_LOSS');
});

test('Target exits the trade even when a trailing stop protects profit', () => {
  const now = new Date('2026-12-18T06:00:00.000Z');
  const position = {
    option_type: 'CE', entry_price: 100, stop_loss: 90, initial_stop_loss: 90,
    trailing_stop: 100, target: 140, opened_at: '2026-12-18T05:50:00.000Z',
  };
  const exitLimits = { max_holding_minutes: 240, eod_exit_time: '15:05' };

  const target = evaluateExitIntelligence({ position, price: 145, now, limits: exitLimits, context: {} });
  assert.equal(target.reason, 'TARGET');

  const unprotected = evaluateExitIntelligence({
    position: { ...position, trailing_stop: null }, price: 145, now, limits: exitLimits, context: {},
  });
  assert.equal(unprotected.reason, 'TARGET');
});

test('Anti-spike rule blocks buying at the top of an impulse candle and allows a pullback', () => {
  const spikeCandle = [{ open: 25.6, high: 40.65, low: 24.75, close: 39, volume: 100 }];
  const spikeLimits = { entry_spike_atr_multiple: 2, entry_spike_pullback_pct: 3 };

  const chase = evaluateEntrySpike({ candles: spikeCandle, premium: 39.75, atr: 7.54, limits: spikeLimits });
  assert.equal(chase.spike, true);
  assert.equal(chase.ok, false);
  assert.match(chase.reasons[0], /Wait for a pullback/);

  const pullback = evaluateEntrySpike({ candles: spikeCandle, premium: 38, atr: 7.54, limits: spikeLimits });
  assert.equal(pullback.spike, true);
  assert.equal(pullback.ok, true);

  const normalCandle = [{ open: 56.1, high: 58.4, low: 46.4, close: 56, volume: 100 }];
  const normal = evaluateEntrySpike({ candles: normalCandle, premium: 55.15, atr: 9.79, limits: spikeLimits });
  assert.equal(normal.spike, false);
  assert.equal(normal.ok, true);
});

test('Rejection reasons put the direction-matching side first and hide the opposite momentum reason', () => {
  const bearish = buildRejectionReasonList({
    direction: 'bearish',
    sideReasons: [
      'CE: Premium momentum is not positive.',
      'PE: No contract fits the available capital.',
    ],
    otherReasons: ['CE blocked: CE premium momentum is not positive (1.20%).', 'Risk controls block entry.'],
  });
  assert.equal(bearish[0], 'PE: No contract fits the available capital.');
  assert.ok(!bearish.includes('CE: Premium momentum is not positive.'));
  assert.ok(!bearish.some((reason) => /CE blocked: .*momentum/i.test(reason)));
  assert.ok(bearish.includes('Risk controls block entry.'));

  const bearishNonMomentum = buildRejectionReasonList({
    direction: 'bearish',
    sideReasons: [
      'CE: Option direction conflicts with NIFTY bearish.',
      'PE: No contract fits the available capital.',
    ],
  });
  assert.equal(bearishNonMomentum[0], 'PE: No contract fits the available capital.');
  assert.ok(bearishNonMomentum.includes('CE: Option direction conflicts with NIFTY bearish.'));

  const bullish = buildRejectionReasonList({
    direction: 'bullish',
    sideReasons: [
      'CE: Premium momentum is not positive.',
      'PE: Premium momentum is not positive.',
    ],
  });
  assert.deepEqual(bullish, ['CE: Premium momentum is not positive.']);
});

test('Risk fit mirrors the plan: chart contract fits at 10% risk, not at 7%', () => {
  const fitTen = evaluateRiskFit({ premium: 129.35, lotSize: 65, limits, atr: 16.95 });
  assert.equal(fitTen.ok, true);
  assert.ok(fitTen.max_risk <= 1000);

  const fitSeven = evaluateRiskFit({
    premium: 129.35, lotSize: 65, atr: 16.95,
    limits: { ...limits, risk_budget: 700, risk_per_trade_pct: 7 },
  });
  assert.equal(fitSeven.ok, false);
  assert.match(fitSeven.reason, /risk budget/);
});
