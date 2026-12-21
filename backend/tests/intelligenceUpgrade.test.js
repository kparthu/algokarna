import test from 'node:test';
import assert from 'node:assert/strict';
import { computeTrailingStop, trailingTestConfigs } from '../src/services/trailingStop.service.js';
import { calculateTradeRisk, buildPositionPlan, HARD_RISK_CEILINGS } from '../src/services/risk.service.js';
import { computeTradeQualityScore, DEFAULT_WEIGHTS } from '../src/services/analysis/qualityScore.service.js';
import { analyzeOptionPremium, classifyMarketCondition } from '../src/services/analysis/marketAnalysis.service.js';
import { evaluateExitIntelligence } from '../src/services/exitIntelligence.service.js';
import { simulateStrategy, computeBacktestMetrics } from '../src/services/backtest.service.js';
import { makeCandles, makeQuote } from './helpers.js';

test('Trailing stop: waits for activation, then only moves forward', () => {
  const base = { mode: 'fixed_pct', entry: 100, initialStop: 80, activationPrice: 120, trailingStopPct: 15 };
  const before = computeTrailingStop({ ...base, highest: 119 });
  assert.equal(before.changed, false);
  assert.equal(before.stop, 80);

  const first = computeTrailingStop({ ...base, highest: 120 });
  assert.equal(first.changed, true);
  assert.equal(first.stop, 102);

  const higher = computeTrailingStop({ ...base, highest: 124, currentStop: 102 });
  assert.equal(higher.changed, true);
  assert.equal(higher.stop, 105.4);

  // Lower highest can never move the stop backwards.
  const backwards = computeTrailingStop({ ...base, highest: 120, currentStop: 105.4 });
  assert.equal(backwards.changed, false);
  assert.equal(backwards.stop, 105.4);
});

test('Trailing stop: never lowers the initial stop (never increases initial risk)', () => {
  const result = computeTrailingStop({
    mode: 'fixed_pct', entry: 100, initialStop: 95, activationPrice: 105, trailingStopPct: 15, highest: 106,
  });
  assert.equal(result.changed, false);
  assert.equal(result.stop, 95);
  assert.ok(result.stop >= 95);
});

test('Trailing stop: ratchet and volatility modes, missing ATR keeps protection', () => {
  const ratchet = computeTrailingStop({
    mode: 'ratchet', entry: 100, initialStop: 80, highest: 120, trailingStopPct: 25,
  });
  assert.equal(ratchet.changed, true);
  assert.equal(ratchet.stop, 115);

  const noAtr = computeTrailingStop({
    mode: 'volatility', entry: 100, initialStop: 80, highest: 130, atr: null, atrMultiplier: 2,
  });
  assert.equal(noAtr.changed, false);
  assert.equal(noAtr.stop, 80);
  assert.match(noAtr.reason, /ATR is unavailable/);

  const vol = computeTrailingStop({
    mode: 'volatility', entry: 100, initialStop: 80, highest: 130, atr: 2, atrMultiplier: 2,
  });
  assert.equal(vol.changed, true);
  assert.equal(vol.stop, 126);

  assert.ok(trailingTestConfigs().length >= 5);
  assert.ok(trailingTestConfigs().some((c) => c.key === 'fixed_15'));
  assert.ok(trailingTestConfigs().some((c) => c.mode === 'volatility'));
});

test('Trade risk includes charges and slippage, and the risk budget rejects one indivisible lot', () => {
  const risk = calculateTradeRisk({ premium: 90, stopLoss: 72, quantity: 65, slippagePct: 0.25 });
  assert.ok(risk.gross_risk > (90 - 72) * 65);
  assert.ok(risk.charges > 0);
  assert.equal(risk.total_risk, Math.round((risk.gross_risk + risk.charges) * 100) / 100);

  const limits = {
    capital: 6500, max_capital_per_trade: 6500, risk_budget: 390, risk_per_trade_pct: 6,
    stop_loss_pct: 20, target_pct: 40, trailing_stop_pct: 15, trail_activation_pct: 20,
    trailing_mode: 'fixed_pct', slippage_pct: 0.25,
  };
  const rejected = buildPositionPlan({ limits, entryPremium: 90, lotSize: 65, mode: 'paper' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.reason, /risk budget/);
  assert.ok(rejected.max_risk > 390);

  // A cheaper premium fits inside the same budget.
  const accepted = buildPositionPlan({ limits, entryPremium: 20, lotSize: 65, mode: 'paper' });
  assert.equal(accepted.ok, true);
  assert.ok(accepted.max_risk <= 390);
  assert.equal(accepted.trailing_mode, 'fixed_pct');
  assert.ok(accepted.risk_pct_of_capital <= 6.01);

  assert.equal(HARD_RISK_CEILINGS.max_trades_per_day, 5);
  assert.equal(HARD_RISK_CEILINGS.risk_per_trade_pct, 10);
});

test('Quality score: weighted, explainable, configurable and advisory only', () => {
  const niftyAnalysis = {
    direction: 'bullish', output: 'BULLISH', volatility: 'NORMAL',
    indicators: { adx14: 30, di_plus14: 25, di_minus14: 15, supertrend_direction: 1 },
  };
  const optionAnalysis = {
    option_technical_score: 80, option_momentum_pct: 2.5, signal_relationship: 'BULLISH CONFIRMATION',
    indicators: { last_close: 100, ema21: 90, vwap: 88, volume_ratio20: 1.5, market_structure: 'HIGHER_HIGHS' },
  };
  const premiumEngine = {
    premium_direction: 'RISING', premium_strength_score: 75, spread_pct: 0.5, open_interest: 5000,
    volume_ratio20: 1.5, indicators: optionAnalysis.indicators,
  };
  const marketCondition = { condition: 'TREND_CONTINUATION' };
  const score = computeTradeQualityScore({
    side: 'CE', niftyAnalysis, optionAnalysis, premiumEngine, marketCondition, weights: DEFAULT_WEIGHTS,
  });
  assert.equal(score.components.length, 7);
  assert.ok(score.total > 55);
  assert.ok(score.top_reasons.length === 3);
  const again = computeTradeQualityScore({
    side: 'CE', niftyAnalysis, optionAnalysis, premiumEngine, marketCondition, weights: DEFAULT_WEIGHTS,
  });
  assert.deepEqual(score, again);

  const weights = { ...DEFAULT_WEIGHTS, momentum: 0, price_action: 0 };
  const custom = computeTradeQualityScore({
    side: 'CE', niftyAnalysis, optionAnalysis, premiumEngine, marketCondition, weights,
  });
  assert.equal(custom.components.find((c) => c.key === 'momentum').weight, 0);

  // Even a perfect score cannot make an over-budget trade pass the risk engine.
  const plan = buildPositionPlan({
    limits: {
      capital: 6500, max_capital_per_trade: 6500, risk_budget: 390, risk_per_trade_pct: 6,
      stop_loss_pct: 20, target_pct: 40, trailing_stop_pct: 15, trail_activation_pct: 20, slippage_pct: 0.25,
    },
    entryPremium: 90, lotSize: 65, mode: 'paper',
  });
  assert.equal(plan.ok, false);
  assert.match(score.note, /risk engine/i);
});

test('Option premium engine uses its own data and market condition engine classifies regimes', () => {
  const premiumCandles = makeCandles({ count: 60, start: 100, step: 1, direction: 'up' });
  const quote = makeQuote({ ltp: 160, bid: 159.5, ask: 160.5, volume: 50000, openInterest: 120000 });
  const result = analyzeOptionPremium({ candles: premiumCandles, quote, optionType: 'CE' });
  assert.equal(result.status, 'READY');
  assert.equal(result.premium_direction, 'RISING');
  assert.ok(result.momentum_pct > 0);
  assert.equal(result.greeks_status, 'UNAVAILABLE');
  assert.ok(result.premium_volatility.stdev_pct != null);

  const niftyCandles = makeCandles({ count: 60, start: 20000, step: 5, direction: 'up' });
  const trend = classifyMarketCondition({
    niftyAnalysis: {
      direction: 'bullish', output: 'BULLISH', volatility: 'NORMAL', atr_pct: 0.9,
      indicators: { adx14: 30 },
    },
    niftyCandles,
    optionPremium: result,
    premiumCandles,
  });
  assert.equal(trend.condition, 'TREND_CONTINUATION');

  const decayPremium = { momentum_pct: -3, premium_volatility: { stdev_pct: 1 } };
  const decay = classifyMarketCondition({
    niftyAnalysis: { direction: 'neutral', output: 'NEUTRAL', volatility: 'NORMAL', indicators: { adx14: 14 } },
    niftyCandles,
    optionPremium: decayPremium,
    premiumCandles,
  });
  assert.equal(decay.condition, 'PREMIUM_DECAY');
  assert.equal(decay.premium_decay, true);

  const upCandles = Array.from({ length: 12 }, (_, i) => ({ ts: new Date(2026, 0, 1, 9, i * 5).toISOString(), open: 100 + i, high: 101 + i, low: 99 + i, close: 100 + i, volume: 100 }));
  const reversed = upCandles.map((c, i) => (i >= 9 ? { ...c, close: c.close - 8, open: c.close } : c));
  const sudden = classifyMarketCondition({
    niftyAnalysis: { direction: 'bullish', output: 'BULLISH', volatility: 'NORMAL', indicators: { adx14: 25 } },
    niftyCandles: reversed,
    optionPremium: result,
    premiumCandles,
  });
  assert.equal(sudden.condition, 'SUDDEN_REVERSAL');
  assert.equal(sudden.sudden_reversal, true);
});

test('Exit intelligence: hard risk limits always take precedence over analytical and EOD signals', () => {
  const now = new Date('2026-12-18T06:00:00.000Z'); // 11:30 IST
  const position = {
    option_type: 'CE', entry_price: 100, stop_loss: 80, initial_stop_loss: 80,
    trailing_stop: null, target: 140, opened_at: '2026-12-18T05:50:00.000Z',
  };
  const limits = { max_holding_minutes: 90, eod_exit_time: '15:15' };

  const stop = evaluateExitIntelligence({ position, price: 79, now, limits, context: {} });
  assert.equal(stop.action, 'EXIT');
  assert.equal(stop.reason, 'STOP_LOSS');
  assert.equal(stop.priority, 'HARD_RISK');

  const trailing = evaluateExitIntelligence({ position: { ...position, trailing_stop: 105 }, price: 104, now, limits, context: {} });
  assert.equal(trailing.reason, 'TRAILING_STOP');
  assert.equal(trailing.priority, 'HARD_RISK');

  const target = evaluateExitIntelligence({ position, price: 141, now, limits, context: {} });
  assert.equal(target.reason, 'TARGET');

  const eodNow = new Date('2026-12-18T09:50:00.000Z'); // 15:20 IST
  const eodStop = evaluateExitIntelligence({ position, price: 79, now: eodNow, limits, context: {} });
  assert.equal(eodStop.reason, 'STOP_LOSS');
  const eod = evaluateExitIntelligence({
    position: { ...position, opened_at: '2026-12-18T09:00:00.000Z' }, price: 100, now: eodNow, limits, context: {},
  });
  assert.equal(eod.reason, 'EOD_EXIT');
  assert.equal(eod.priority, 'MANDATORY_EOD');

  const longHeld = evaluateExitIntelligence({
    position: { ...position, opened_at: '2026-12-18T04:20:00.000Z' }, price: 100, now, limits, context: {},
  });
  assert.equal(longHeld.reason, 'MAX_HOLDING_DURATION');

  const reversal = evaluateExitIntelligence({
    position, price: 100, now, limits,
    context: { niftyAnalysis: { status: 'READY', direction: 'bearish', indicators: { supertrend_direction: -1 } } },
  });
  assert.equal(reversal.reason, 'UNDERLYING_TREND_REVERSAL');

  const momentum = evaluateExitIntelligence({
    position, price: 100, now, limits, context: { optionIndicators: { premium_momentum_5_pct: -4 } },
  });
  assert.equal(momentum.reason, 'OPTION_MOMENTUM_DETERIORATION');

  const contraction = evaluateExitIntelligence({
    position, price: 98, now, limits, context: { optionIndicators: { atr14: 1 }, atrPrev: 2 },
  });
  assert.equal(contraction.reason, 'VOLATILITY_CONTRACTION');

  const hold = evaluateExitIntelligence({ position, price: 101, now, limits, context: {} });
  assert.equal(hold.action, 'HOLD');
});

test('Backtest simulation: next-candle entry, stop-first ordering, trailing ratchet and no look-ahead', () => {
  const strategy = { evaluate: (ind) => ind?.enter === true, exitOn: () => false };
  const mk = (ts, open, high, low, close) => ({ ts: new Date(ts).toISOString(), open, high, low, close, volume: 100 });
  const t0 = Date.UTC(2026, 11, 16, 4, 0);
  const candles = Array.from({ length: 42 }, (_, i) => mk(t0 + i * 5 * 60_000, 100, 100.5, 99.5, 100));
  candles[36] = mk(t0 + 36 * 5 * 60_000, 100, 103, 99, 102);
  candles[37] = mk(t0 + 37 * 5 * 60_000, 102, 122, 101, 121);
  candles[38] = mk(t0 + 38 * 5 * 60_000, 121, 130, 120, 129);
  candles[39] = mk(t0 + 39 * 5 * 60_000, 129, 129, 110, 112);
  const indicatorSeries = candles.map((_, i) => ({ enter: i === 35, atr14: 2 }));
  const trades = simulateStrategy({
    candles, indicatorSeries, strategy, quantity: 1, stopPct: 20, targetPct: 40,
    trailConfig: { mode: 'fixed_pct', trailing_stop_pct: 10 }, trailActivationPct: 20, slippagePct: 0,
  });
  assert.equal(trades.length, 1);
  assert.equal(trades[0].entry_ts, candles[36].ts);
  assert.equal(trades[0].entry_price, 100);
  assert.equal(trades[0].exit_reason, 'TRAILING_STOP');
  assert.equal(trades[0].trailing_stop_used, Math.round(130 * 0.9 * 100) / 100);
  assert.ok(trades[0].mfe_amount > 0);
  assert.ok(trades[0].exit_efficiency_pct != null);

  // Stop is checked before target on the same candle (conservative).
  const stopFirst = Array.from({ length: 38 }, (_, i) => mk(t0 + i * 5 * 60_000, 100, 100.5, 99.5, 100));
  stopFirst[36] = mk(t0 + 36 * 5 * 60_000, 100, 101, 99, 100);
  stopFirst[37] = mk(t0 + 37 * 5 * 60_000, 100, 200, 50, 100);
  const stopCandles = stopFirst.slice(0, 38);
  const stopTrades = simulateStrategy({
    candles: stopCandles, indicatorSeries: stopCandles.map((_, i) => ({ enter: i === 35, atr14: 2 })),
    strategy, quantity: 1, stopPct: 20, targetPct: 40,
    trailConfig: { mode: 'fixed_pct', trailing_stop_pct: 15 }, trailActivationPct: 20, slippagePct: 0,
  });
  assert.equal(stopTrades[0].exit_reason, 'STOP_LOSS');
  assert.equal(stopTrades[0].exit_price, 80);

  const metrics = computeBacktestMetrics([{ net_pnl: 100, charges: 10 }, { net_pnl: -40, charges: 10 }], 6500);
  assert.equal(metrics.profit_factor, 2.5);
  assert.equal(metrics.charges_per_trade, 10);
  assert.ok('avg_mfe' in metrics && 'avg_exit_efficiency_pct' in metrics);
});
