import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateOptionPremiumMomentum,
  evaluateConfirmationCandle,
  premiumMomentumConditionsFromIndicators,
  STRATEGY_ID,
  STRATEGY_NAME,
  STRATEGY_NUMERIC_ID,
  STRATEGY_SETTINGS,
  STRATEGY_CONDITION_KEYS,
  CONFIRMATION_CHECK_KEYS,
} from '../src/services/strategy/optionPremiumMomentum.service.js';
import { STRATEGIES, getStrategies, getStrategy } from '../src/services/backtest.service.js';
import { bollingerBands, computeIndicatorSet } from '../src/lib/indicators.js';
import { STRATEGY_TYPES, assertKnownStrategyId, strategyInfo } from '../src/services/strategy/strategyRegistry.service.js';
import { closePool } from '../src/db.js';

test.after(async () => {
  await closePool();
});

// Fixed decision time: 11:01 IST, inside the trading window. The last completed
// 5-minute premium candle is 05:25Z (age 360s, closed at 05:30Z).
const NOW = new Date('2026-12-16T05:31:00.000Z');
const INT = 5 * 60_000;
const LAST = new Date('2026-12-16T05:25:00.000Z').getTime();

function buildCandles(rows, { lastTs = LAST, complete = true } = {}) {
  const start = lastTs - (rows.length - 1) * INT;
  return rows.map((r, i) => {
    const close = r.close;
    const open = r.open ?? (i === 0 ? close : rows[i - 1].close);
    const high = r.high ?? Math.max(open, close) + 0.2;
    const low = r.low ?? Math.min(open, close) - 0.2;
    return {
      ts: new Date(start + i * INT).toISOString(),
      open, high, low, close,
      volume: r.volume ?? 50000,
      is_complete: r.is_complete ?? complete,
    };
  });
}

const rising = (count = 60, start = 50, step = 1) => Array.from({ length: count }, (_, i) => ({ close: start + i * step }));
const falling = (count = 60, start = 110, step = 1) => Array.from({ length: count }, (_, i) => ({ close: start - i * step }));

function evaluate(side, rows, opts = {}) {
  return evaluateOptionPremiumMomentum({
    side,
    candles: buildCandles(rows, opts),
    now: opts.now ?? NOW,
    macdAllPositive: true,
  });
}

test('strategy identity and settings are unique and configurable', () => {
  assert.equal(STRATEGY_ID, 'option_premium_momentum');
  assert.equal(STRATEGY_NAME, 'Option Premium Momentum');
  assert.equal(STRATEGY_NUMERIC_ID, 4);
  assert.equal(STRATEGY_SETTINGS.supertrend_period, 10);
  assert.equal(STRATEGY_SETTINGS.supertrend_multiplier, 3);
  assert.equal(STRATEGY_SETTINGS.bollinger_period, 20);
  assert.equal(STRATEGY_SETTINGS.bollinger_stddev, 2);
  assert.equal(STRATEGY_SETTINGS.bollinger_band, 'middle');
  assert.equal(STRATEGY_SETTINGS.macd_fast, 12);
  assert.equal(STRATEGY_SETTINGS.macd_slow, 26);
  assert.equal(STRATEGY_SETTINGS.macd_signal, 9);
  assert.equal(STRATEGY_SETTINGS.macd_signal_min, 1);
  assert.equal(STRATEGY_SETTINGS.macd_line_min, 1);
  assert.equal(STRATEGY_TYPES.length, 2);
  assert.ok(STRATEGY_TYPES.some((s) => s.id === 'baseline'));
  assert.ok(STRATEGY_TYPES.some((s) => s.id === STRATEGY_ID && s.numeric_id === 4));
  assert.equal(assertKnownStrategyId(STRATEGY_ID), STRATEGY_ID);
  assert.equal(assertKnownStrategyId(undefined), 'baseline');
  assert.throws(() => assertKnownStrategyId('unknown_strategy'), /Unknown strategy_id/);
  assert.equal(strategyInfo(STRATEGY_ID).name, STRATEGY_NAME);
});

test('CE and PE signals fire when all four premium conditions pass; PE conditions are not inverted', () => {
  const rows = rising();
  const ce = evaluate('CE', rows);
  const pe = evaluate('PE', rows);

  for (const result of [ce, pe]) {
    assert.equal(result.strategy_id, STRATEGY_ID);
    assert.equal(result.data_ok, true, result.reason);
    assert.equal(result.data_status, 'OK');
    assert.equal(result.signal, true, result.reason);
    assert.deepEqual(result.conditions, {
      close_above_supertrend: true,
      close_above_vwap: true,
      close_above_bb_middle: true,
      macd_above_one: true,
      macd_above_signal: true,
      macd_histogram_above_zero: true,
    });
    assert.ok(result.indicators.macd > 1, 'MACD line must be above +1');
    assert.ok(result.indicators.macd > result.indicators.macd_signal, 'MACD line must be above its signal line');
    assert.ok(result.indicators.macd_histogram > 0, 'MACD histogram must be positive');
    assert.equal(result.indicators.last_close, 109);
    assert.ok(result.indicators.last_close > result.indicators.supertrend_10_3);
    assert.ok(result.indicators.last_close > result.indicators.vwap);
    assert.ok(result.indicators.last_close > result.indicators.bb_middle_20);
  }
  // Same rules for both sides: the only difference is the side label.
  assert.deepEqual(ce.conditions, pe.conditions);
  assert.deepEqual(ce.indicators, pe.indicators);
  assert.equal(ce.side, 'CE');
  assert.equal(pe.side, 'PE');

  // A falling premium series fails for both sides (PE is not flipped to pass).
  const ceDown = evaluate('CE', falling());
  const peDown = evaluate('PE', falling());
  assert.equal(ceDown.signal, false);
  assert.equal(peDown.signal, false);
  assert.deepEqual(ceDown.conditions, peDown.conditions);
  assert.equal(ceDown.conditions.close_above_supertrend, false);
  assert.equal(ceDown.conditions.close_above_vwap, false);
  assert.equal(ceDown.conditions.close_above_bb_middle, false);
  assert.equal(ceDown.conditions.macd_above_one, false);
  assert.equal(ceDown.conditions.macd_above_signal, false);
  assert.equal(ceDown.conditions.macd_histogram_above_zero, false);
});

test('signal is rejected when any single condition fails (CE and PE)', () => {
  // 1. Close not above Supertrend (10, 3): wide last candle raises ATR and flips Supertrend.
  const supertrendFail = [...rising(59), { close: 109, high: 600, low: 108.5 }];
  // 2. Close not above VWAP: early high-volume candles at a higher price, then a rise below VWAP.
  const vwapFail = [
    ...Array.from({ length: 15 }, () => ({ close: 140, volume: 500000 })),
    ...Array.from({ length: 45 }, (_, i) => ({ close: 100 + i * 0.85, volume: 1000 })),
  ];
  // 3. Close not above Bollinger middle (20, 2): drift up, then close below the 20-SMA.
  const bbFail = [
    100, 99.05, 98.73, 99.72, 99.61, 99.72, 99.7, 98.72, 98.7, 99.65, 98.69, 98.29, 99.06, 98.08, 97.21,
    98.27, 98.95, 99.13, 99.03, 99.29, 99.5, 99.1, 98.8, 98.17, 98.16, 99.9, 100.87, 102.44, 102.4, 103.26,
    103.77, 103.71, 104.76, 104.17, 105.57, 106.82, 107.53, 108.89, 109.42, 110.63, 112.11, 113.45, 114.74,
    114.95, 114.17, 113.66, 114.35, 113.79, 113.18, 114.45, 113.83, 113.72, 114.63, 113.48, 113.36, 113.11,
    113.53, 112.75, 111.76, 113.04,
  ].map((close) => ({ close }));
  // 4. MACD line not strictly above +1: gentle rise gives a small MACD line.
  const macdFail = rising(60, 100, 0.05);

  const cases = [
    ['supertrend', supertrendFail, 'close_above_supertrend'],
    ['vwap', vwapFail, 'close_above_vwap'],
    ['bb_middle', bbFail, 'close_above_bb_middle'],
    ['macd', macdFail, 'macd_above_one'],
  ];
  for (const [label, rows, failedKey] of cases) {
    const ce = evaluate('CE', rows);
    const pe = evaluate('PE', rows);
    assert.equal(ce.signal, false, `${label}: CE must be rejected`);
    assert.equal(pe.signal, false, `${label}: PE must be rejected`);
    assert.ok(ce.failed_conditions.includes(failedKey), `${label}: ${failedKey} should fail`);
    assert.deepEqual(pe.failed_conditions, ce.failed_conditions, `${label}: PE must fail the same way, not inverted`);
    assert.equal(ce.data_ok, true, `${label}: data is valid, only the condition fails`);
    assert.ok(ce.reason.includes('failed'));
    assert.equal(ce.reasons.length, ce.failed_conditions.length);
    for (const key of STRATEGY_CONDITION_KEYS) {
      assert.equal(ce.conditions[key], !ce.failed_conditions.includes(key), `${label}: unexpected condition ${key}`);
    }
  }
});

test('pure condition helper requires all price conditions, MACD line above +1 and above signal, and histogram above 0', () => {
  const pass = {
    last_close: 100, supertrend_10_3: 99, vwap: 98, bb_middle_20: 97,
    macd: 2, macd_signal: 1.5, macd_histogram: 0.5,
  };
  assert.equal(premiumMomentumConditionsFromIndicators(pass).signal, true);
  assert.equal(premiumMomentumConditionsFromIndicators({ ...pass, macd: 1 }).signal, false, 'MACD line equal to +1 must fail');
  assert.equal(premiumMomentumConditionsFromIndicators({ ...pass, macd: 0 }).signal, false, 'MACD line equal to 0 must fail');
  assert.equal(premiumMomentumConditionsFromIndicators({ ...pass, macd: -0.5 }).signal, false, 'negative MACD line must fail');
  assert.equal(premiumMomentumConditionsFromIndicators({ ...pass, macd: 1.5 }).signal, false, 'MACD line equal to its signal line must fail');
  assert.equal(premiumMomentumConditionsFromIndicators({ ...pass, macd_signal: 2 }).signal, false, 'MACD line below its signal line must fail');
  assert.equal(premiumMomentumConditionsFromIndicators({ ...pass, macd_histogram: 0 }).signal, false, 'MACD histogram equal to 0 must fail');
  assert.equal(premiumMomentumConditionsFromIndicators({ ...pass, macd_histogram: -0.1 }).signal, false, 'negative MACD histogram must fail');
  assert.equal(premiumMomentumConditionsFromIndicators({ ...pass, last_close: 99 }).signal, false, 'close equal to Supertrend must fail');
  assert.equal(premiumMomentumConditionsFromIndicators({ ...pass, last_close: 98 }).signal, false, 'close equal to VWAP must fail');
  assert.equal(premiumMomentumConditionsFromIndicators({ ...pass, last_close: 97 }).signal, false, 'close equal to Bollinger middle must fail');
  for (const key of ['supertrend_10_3', 'vwap', 'bb_middle_20', 'macd', 'macd_signal', 'macd_histogram', 'last_close']) {
    assert.equal(premiumMomentumConditionsFromIndicators({ ...pass, [key]: null }).signal, false, `${key} missing must fail`);
  }
});

test('old rule without macdAllPositive keeps the four base conditions', () => {
  const pass = {
    last_close: 100, supertrend_10_3: 99, vwap: 98, bb_middle_20: 97,
    macd: -1, macd_signal: 2, macd_histogram: -0.5,
  };
  const oldRule = premiumMomentumConditionsFromIndicators(pass, { macdAllPositive: false });
  assert.equal(oldRule.signal, true, 'old rule ignores MACD line and histogram');
  assert.deepEqual(Object.keys(oldRule.conditions), [
    'close_above_supertrend', 'close_above_vwap', 'close_above_bb_middle', 'macd_signal_above_one',
  ]);
  const newRule = premiumMomentumConditionsFromIndicators(pass, { macdAllPositive: true });
  assert.equal(newRule.signal, false, 'new rule rejects MACD line below +1, line below signal, and negative histogram');
  assert.deepEqual(newRule.failed_conditions, ['macd_above_one', 'macd_above_signal', 'macd_histogram_above_zero']);

  const rows = rising();
  const legacy = evaluateOptionPremiumMomentum({ side: 'CE', candles: buildCandles(rows), now: NOW });
  assert.equal(legacy.signal, true);
  assert.deepEqual(Object.keys(legacy.conditions), [
    'close_above_supertrend', 'close_above_vwap', 'close_above_bb_middle', 'macd_signal_above_one',
  ]);

  const signalCandle = { open: 100, high: 102, low: 99, close: 101 };
  const confirmationCandle = { open: 101, high: 103, low: 100.5, close: 102.5 };
  const indicators = { supertrend_10_3: 99, vwap: 98, bb_middle_20: 97, macd: -1, macd_signal: 2, macd_histogram: -0.5 };
  const oldConfirm = evaluateConfirmationCandle({ signalCandle, confirmationCandle, indicators, macdAllPositive: false });
  assert.equal(oldConfirm.passed, true);
  assert.equal('macd_above_one' in oldConfirm.checks, false);
  assert.equal('macd_above_signal' in oldConfirm.checks, false);
  assert.equal('macd_histogram_above_zero' in oldConfirm.checks, false);
  const newConfirm = evaluateConfirmationCandle({ signalCandle, confirmationCandle, indicators, macdAllPositive: true });
  assert.equal(newConfirm.passed, false);
  assert.deepEqual(newConfirm.failed_checks, ['macd_above_one', 'macd_above_signal', 'macd_histogram_above_zero']);
});

test('stale, unclosed, incomplete, future and insufficient premium candles are rejected', () => {
  const rows = rising();
  // Stale: last completed candle is 20 minutes old (limit 600s).
  const stale = evaluate('CE', rows, { now: new Date(LAST + 20 * 60_000) });
  assert.equal(stale.signal, false);
  assert.equal(stale.data_ok, false);
  assert.equal(stale.data_status, 'STALE_CANDLE');
  assert.match(stale.reason, /stale/i);
  assert.equal(evaluate('PE', rows, { now: new Date(LAST + 20 * 60_000) }).data_status, 'STALE_CANDLE');

  // Unclosed: last candle starts 60s ago and is still forming at decision time.
  const unclosed = evaluateOptionPremiumMomentum({
    side: 'CE',
    candles: buildCandles(rows, { lastTs: new Date('2026-12-16T05:30:00.000Z').getTime() }),
    now: new Date('2026-12-16T05:31:00.000Z'),
  });
  assert.equal(unclosed.signal, false);
  assert.equal(unclosed.data_ok, false);
  assert.equal(unclosed.data_status, 'CANDLE_NOT_CLOSED');

  // Incomplete: a supplied candle is flagged as not complete.
  const incomplete = evaluateOptionPremiumMomentum({
    side: 'CE',
    candles: buildCandles(rows).map((candle, i) => (i === rows.length - 1 ? { ...candle, is_complete: false } : candle)),
    now: NOW,
  });
  assert.equal(incomplete.signal, false);
  assert.equal(incomplete.data_ok, false);
  assert.equal(incomplete.data_status, 'INCOMPLETE_CANDLE');

  // Future candle is rejected.
  const future = evaluateOptionPremiumMomentum({
    side: 'CE',
    candles: buildCandles(rows, { lastTs: LAST + 10 * 60_000 }),
    now: NOW,
  });
  assert.equal(future.signal, false);
  assert.equal(future.data_status, 'CANDLE_TIMESTAMP_IN_FUTURE');

  // Not enough completed candles for the indicators.
  const short = evaluate('CE', rising(20));
  assert.equal(short.signal, false);
  assert.equal(short.data_ok, false);
  assert.equal(short.data_status, 'INSUFFICIENT_DATA');
});

test('Bollinger middle band is 20-SMA; indicator set keeps existing indicator values', () => {
  const closes = Array.from({ length: 25 }, (_, i) => 100 + i);
  const bands = bollingerBands(closes, 20, 2);
  assert.equal(bands.middle[24], Number((closes.slice(5).reduce((a, b) => a + b, 0) / 20).toFixed(10)));
  assert.ok(bands.upper[24] > bands.middle[24]);
  assert.ok(bands.lower[24] < bands.middle[24]);
  const candles = buildCandles(closes.map((close) => ({ close })), { lastTs: LAST });
  const set = computeIndicatorSet(candles);
  assert.equal(set.bb_middle_20, bands.middle[24]);
  assert.equal(set.last_close, 124);
  // Existing fields are still computed.
  for (const key of ['ema7', 'ema21', 'rsi14', 'macd', 'macd_signal', 'macd_histogram', 'supertrend_10_3', 'supertrend_direction', 'vwap', 'atr14']) {
    assert.notEqual(set[key], undefined, `${key} must still be present`);
  }
});

test('existing built-in strategies 1-3 are unchanged; Option Premium Momentum is added as id 4', () => {
  const list = getStrategies();
  assert.equal(list.length, 4);
  const byId = new Map(list.map((s) => [s.id, s]));
  assert.deepEqual(
    { id: byId.get(1).id, name: byId.get(1).name, conditions: byId.get(1).conditions, description: byId.get(1).description },
    { id: 1, name: 'Supertrend + EMA Trend', conditions: 2, description: 'Long when Supertrend is up and EMA7 is above EMA21; exit on Supertrend flip, stop or target.' },
  );
  assert.deepEqual(
    { id: byId.get(2).id, name: byId.get(2).name, conditions: byId.get(2).conditions, description: byId.get(2).description },
    { id: 2, name: 'EMA Crossover + RSI', conditions: 2, description: 'Long when EMA7 crosses above EMA21 with RSI at or above 50; exit on EMA cross down.' },
  );
  assert.deepEqual(
    { id: byId.get(3).id, name: byId.get(3).name, conditions: byId.get(3).conditions, description: byId.get(3).description },
    { id: 3, name: 'VWAP Momentum', conditions: 3, description: 'Long when price is above VWAP with positive MACD histogram and RSI between 50 and 70; exit below VWAP.' },
  );
  const added = byId.get(4);
  assert.equal(added.key, STRATEGY_ID);
  assert.equal(added.name, STRATEGY_NAME);
  assert.equal(added.conditions, 6);
  assert.equal(added.version, 'v1');

  // Existing evaluate/exitOn rules behave exactly as before.
  const s1 = getStrategy(1);
  assert.equal(s1.evaluate({ supertrend_direction: 1, ema7: 10, ema21: 9 }), true);
  assert.equal(s1.evaluate({ supertrend_direction: -1, ema7: 10, ema21: 9 }), false);
  assert.equal(s1.evaluate({ supertrend_direction: 1, ema7: 9, ema21: 10 }), false);
  assert.equal(s1.exitOn({ supertrend_direction: -1 }), true);
  assert.equal(s1.exitOn({ supertrend_direction: 1 }), false);
  const s2 = getStrategy(2);
  assert.equal(s2.evaluate({ ema7: 10, ema21: 9, rsi14: 55 }, { ema7: 8, ema21: 9 }), true);
  assert.equal(s2.evaluate({ ema7: 10, ema21: 9, rsi14: 40 }, { ema7: 8, ema21: 9 }), false);
  assert.equal(s2.evaluate({ ema7: 10, ema21: 9, rsi14: 55 }, { ema7: 10, ema21: 9 }), false);
  assert.equal(s2.exitOn({ ema7: 8, ema21: 9 }), true);
  const s3 = getStrategy(3);
  assert.equal(s3.evaluate({ vwap: 90, last_close: 100, macd_histogram: 1, rsi14: 60 }), true);
  assert.equal(s3.evaluate({ vwap: 90, last_close: 100, macd_histogram: -0.1, rsi14: 60 }), false);
  assert.equal(s3.evaluate({ vwap: 90, last_close: 100, macd_histogram: 1, rsi14: 75 }), false);
  assert.equal(s3.exitOn({ vwap: 110, last_close: 100 }), true);

  // New strategy evaluates through the same shared condition helper.
  const s4 = getStrategy(4);
  const s4pass = { last_close: 100, supertrend_10_3: 99, vwap: 98, bb_middle_20: 97, macd: 2, macd_signal: 1.5, macd_histogram: 0.5 };
  assert.equal(s4.evaluate(s4pass), true);
  assert.equal(s4.evaluate({ ...s4pass, macd_signal: 2 }), false);
  assert.equal(s4.evaluate({ ...s4pass, macd: 1 }), false);
  assert.equal(s4.evaluate({ ...s4pass, macd: 0 }), false);
  assert.equal(s4.evaluate({ ...s4pass, macd_histogram: 0 }), false);
  assert.equal(s4.exitOn({}), false);
  assert.equal(STRATEGIES.every((s) => typeof s.evaluate === 'function' && typeof s.exitOn === 'function'), true);
});

test('confirmation candle rule requires green, higher high, low above levels, MACD line above +1 and above signal, histogram above 0', () => {
  const signalCandle = { open: 100, high: 102, low: 99, close: 101 };
  const confirmationCandle = { open: 101, high: 103, low: 100.5, close: 102.5 };
  const indicators = { supertrend_10_3: 99, vwap: 98, bb_middle_20: 97, macd: 2, macd_signal: 1.5, macd_histogram: 0.5 };
  const ok = evaluateConfirmationCandle({ signalCandle, confirmationCandle, indicators });
  assert.equal(ok.passed, true);
  assert.deepEqual(ok.failed_checks, []);
  assert.equal(ok.checks.green_candle, true);
  assert.equal(ok.checks.higher_high, true);
  assert.equal(ok.checks.low_above_supertrend, true);
  assert.equal(ok.checks.low_above_vwap, true);
  assert.equal(ok.checks.low_above_bb_middle, true);
  assert.equal(ok.checks.macd_above_one, true);
  assert.equal(ok.checks.macd_above_signal, true);
  assert.equal(ok.checks.macd_histogram_above_zero, true);

  const cases = [
    ['green_candle', { ...confirmationCandle, open: 103, close: 102.5 }],
    ['higher_high', { ...confirmationCandle, high: 102 }],
    ['low_above_supertrend', { ...confirmationCandle, low: 99 }],
    ['low_above_vwap', { ...confirmationCandle, low: 98 }],
    ['low_above_bb_middle', { ...confirmationCandle, low: 97 }],
  ];
  for (const [failedKey, candle] of cases) {
    const res = evaluateConfirmationCandle({ signalCandle, confirmationCandle: candle, indicators });
    assert.equal(res.passed, false, `${failedKey} must fail the confirmation`);
    assert.equal(res.checks[failedKey], false);
    assert.ok(res.failed_checks.includes(failedKey), `${failedKey} must be listed`);
  }
  for (const key of CONFIRMATION_CHECK_KEYS) {
    assert.equal(typeof ok.checks[key], 'boolean', `${key} check must be reported`);
  }
  const macdLine = evaluateConfirmationCandle({ signalCandle, confirmationCandle, indicators: { ...indicators, macd: 1, macd_signal: 0.5 } });
  assert.equal(macdLine.passed, false, 'MACD line equal to +1 must fail');
  assert.deepEqual(macdLine.failed_checks, ['macd_above_one']);
  const macdSignal = evaluateConfirmationCandle({ signalCandle, confirmationCandle, indicators: { ...indicators, macd: 1.5 } });
  assert.equal(macdSignal.passed, false, 'MACD line equal to its signal line must fail');
  assert.deepEqual(macdSignal.failed_checks, ['macd_above_signal']);
  const macdHistogram = evaluateConfirmationCandle({ signalCandle, confirmationCandle, indicators: { ...indicators, macd_histogram: -0.1 } });
  assert.equal(macdHistogram.passed, false, 'negative MACD histogram must fail');
  assert.deepEqual(macdHistogram.failed_checks, ['macd_histogram_above_zero']);
  const missing = evaluateConfirmationCandle({ signalCandle, confirmationCandle, indicators: { ...indicators, vwap: null } });
  assert.equal(missing.passed, false, 'missing VWAP must fail');
  assert.ok(missing.failed_checks.includes('low_above_vwap'));
});

test('confirmed entry needs the signal candle plus a passing next candle', () => {
  const rows = rising();
  const build = (overrides = {}) => buildCandles(rows.map((row, i) => ({ ...row, ...(overrides[i] ?? {}) })), { lastTs: LAST });
  // Rising candles: signal candle passes all four, next candle is green with a
  // higher high and its low stays above all three price levels.
  const passed = evaluateOptionPremiumMomentum({ side: 'CE', candles: build(), now: NOW, requireConfirmation: true, macdAllPositive: true });
  assert.equal(passed.data_ok, true);
  assert.equal(passed.signal, true);
  assert.equal(passed.confirmation.required, true);
  assert.equal(passed.confirmation.passed, true);
  assert.deepEqual(passed.confirmation.failed_checks, []);
  assert.equal(passed.reason.includes('confirmed the entry'), true);

  // Without the flag, the original single-candle rule is unchanged.
  const legacy = evaluateOptionPremiumMomentum({ side: 'CE', candles: build(), now: NOW });
  assert.equal(legacy.signal, true);
  assert.equal(legacy.confirmation, undefined);

  // Red confirmation candle blocks the entry.
  const red = evaluateOptionPremiumMomentum({
    side: 'CE',
    candles: build({ [rows.length - 1]: { open: 109, close: 108.5, high: 109.2, low: 108 } }),
    now: NOW,
    requireConfirmation: true,
    macdAllPositive: true,
  });
  assert.equal(red.signal, false);
  assert.equal(red.confirmation.checks.green_candle, false);
  assert.ok(red.confirmation.failed_checks.includes('green_candle'));
  assert.equal(red.failed_conditions.length, 0, 'the signal candle conditions still passed');

  // Confirmation low below Bollinger middle blocks the entry.
  const lowBreak = evaluateOptionPremiumMomentum({
    side: 'PE',
    candles: build({ [rows.length - 1]: { low: 99 } }),
    now: NOW,
    requireConfirmation: true,
    macdAllPositive: true,
  });
  assert.equal(lowBreak.signal, false);
  assert.equal(lowBreak.confirmation.checks.low_above_bb_middle, false);

  // When the signal candle fails, the entry is blocked and reports signal reasons.
  const weakSignal = evaluateOptionPremiumMomentum({
    side: 'CE',
    candles: build({
      [rows.length - 2]: { close: 80 },
      [rows.length - 1]: { close: 81 },
    }),
    now: NOW,
    requireConfirmation: true,
    macdAllPositive: true,
  });
  assert.equal(weakSignal.signal, false);
  assert.equal(weakSignal.confirmation.signal_conditions.close_above_bb_middle, false);
  assert.equal(weakSignal.confirmation.passed, false);
  assert.match(weakSignal.reason, /signal candle/i);
});
