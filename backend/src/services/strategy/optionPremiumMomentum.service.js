// Additional shared strategy: Option Premium Momentum (CE and PE).
// All indicators are calculated only from the selected option contract's own
// completed premium OHLC candles. NIFTY, spot, futures and underlying candles
// are never inputs to this module. The rule set is identical for CE and PE:
// both buy an option whose premium is expected to rise, so PE conditions are
// never inverted. There is no mode input: PAPER and LIVE call this same code.
import { config } from '../../config.js';
import { computeIndicatorSet, bollingerBands } from '../../lib/indicators.js';
import { classifyCandle } from '../market/freshness.service.js';

export const STRATEGY_ID = 'option_premium_momentum';
export const STRATEGY_NAME = 'Option Premium Momentum';
export const STRATEGY_NUMERIC_ID = 4;
export const STRATEGY_SETTINGS = Object.freeze({
  supertrend_period: 10,
  supertrend_multiplier: 3,
  vwap: 'session (completed premium candles)',
  bollinger_period: 20,
  bollinger_stddev: 2,
  bollinger_band: 'middle',
  macd_fast: 12,
  macd_slow: 26,
  macd_signal: 9,
  macd_signal_min: 1,
});
export const STRATEGY_CONDITION_KEYS = Object.freeze([
  'close_above_supertrend',
  'close_above_vwap',
  'close_above_bb_middle',
  'macd_signal_above_one',
]);

function round(value, digits = 4) {
  if (value == null || !Number.isFinite(Number(value))) return null;
  return Number(Number(value).toFixed(digits));
}

function finite(value) {
  return value != null && Number.isFinite(Number(value));
}

// Pure condition check over an indicator set. Reused by the backtest registry
// so there is one rule definition. All four conditions must be true. Strict
// comparisons are used for the MACD signal threshold (signal > +1).
export function premiumMomentumConditionsFromIndicators(indicators = {}) {
  const close = finite(indicators.last_close) ? Number(indicators.last_close) : null;
  const supertrendValue = finite(indicators.supertrend_10_3) ? Number(indicators.supertrend_10_3) : null;
  const vwapValue = finite(indicators.vwap) ? Number(indicators.vwap) : null;
  const bbMiddle = finite(indicators.bb_middle_20) ? Number(indicators.bb_middle_20) : null;
  const macdSignal = finite(indicators.macd_signal) ? Number(indicators.macd_signal) : null;
  const conditions = {
    close_above_supertrend: close != null && supertrendValue != null && close > supertrendValue,
    close_above_vwap: close != null && vwapValue != null && close > vwapValue,
    close_above_bb_middle: close != null && bbMiddle != null && close > bbMiddle,
    macd_signal_above_one: macdSignal != null && macdSignal > STRATEGY_SETTINGS.macd_signal_min,
  };
  const failed = STRATEGY_CONDITION_KEYS.filter((key) => !conditions[key]);
  return {
    conditions,
    failed_conditions: failed,
    signal: failed.length === 0,
    values: {
      close,
      supertrend_10_3: supertrendValue,
      vwap: vwapValue,
      bb_middle_20: bbMiddle,
      macd_signal: macdSignal,
    },
  };
}

function conditionDetail(key, values) {
  switch (key) {
    case 'close_above_supertrend':
      return `Premium close ₹${round(values.close)} is not above Supertrend (10, 3) ₹${round(values.supertrend_10_3)}.`;
    case 'close_above_vwap':
      return `Premium close ₹${round(values.close)} is not above VWAP ₹${round(values.vwap)}.`;
    case 'close_above_bb_middle':
      return `Premium close ₹${round(values.close)} is not above the Bollinger (20, 2) middle band ₹${round(values.bb_middle_20)}.`;
    case 'macd_signal_above_one':
      return `MACD (12, 26, 9) signal line ${round(values.macd_signal)} is not strictly above +1.`;
    default:
      return `${key} failed.`;
  }
}

function baseResult(side) {
  return {
    strategy_id: STRATEGY_ID,
    strategy_key: STRATEGY_ID,
    strategy_name: STRATEGY_NAME,
    strategy_numeric_id: STRATEGY_NUMERIC_ID,
    side,
    settings: STRATEGY_SETTINGS,
  };
}

// Evaluate the strategy for one side (CE or PE) using only that option
// contract's own completed premium candles. Identical logic for both sides.
export function evaluateOptionPremiumMomentum({
  side,
  candles = [],
  now = new Date(),
  minCandles = config.optionCandleLookback,
  maxCandleAgeSeconds = config.optionCandleFreshSeconds,
  intervalMs = config.candleMinutes * 60_000,
} = {}) {
  const safeSide = String(side ?? '').toUpperCase();
  if (!['CE', 'PE'].includes(safeSide)) {
    throw Object.assign(new Error('Option Premium Momentum needs an option side: CE or PE.'), { status: 422 });
  }
  const nowDate = new Date(now);
  const nowMs = nowDate.getTime();
  const list = Array.isArray(candles) ? candles : [];
  const result = {
    ...baseResult(safeSide),
    signal: false,
    data_ok: false,
    data_status: 'INSUFFICIENT_DATA',
    candles_count: list.length,
    last_candle_at: list.length ? list[list.length - 1]?.ts ?? null : null,
    conditions: {
      close_above_supertrend: false,
      close_above_vwap: false,
      close_above_bb_middle: false,
      macd_signal_above_one: false,
    },
    failed_conditions: [...STRATEGY_CONDITION_KEYS],
    values: { close: null, supertrend_10_3: null, vwap: null, bb_middle_20: null, macd_signal: null },
    reason: null,
  };
  const fail = (status, reason) => ({ ...result, data_status: status, reason });

  if (!Number.isFinite(nowMs)) return fail('INVALID_TIME', 'Decision time is invalid.');
  if (list.length < minCandles) {
    return fail('INSUFFICIENT_DATA', `Need ${minCandles} completed option premium 5-minute candles; only ${list.length} are stored.`);
  }
  for (const candle of list) {
    if (!candle || candle.is_complete === false) {
      return fail('INCOMPLETE_CANDLE', 'An incomplete option premium candle was supplied. Only completed premium candles can be used.');
    }
    const ts = new Date(candle.ts).getTime();
    if (!Number.isFinite(ts) || !finite(candle.open) || !finite(candle.high) || !finite(candle.low) || !finite(candle.close) || Number(candle.close) <= 0) {
      return fail('INVALID_CANDLE', 'An option premium candle has missing or invalid OHLC values.');
    }
    if (Number(candle.high) < Number(candle.low)) {
      return fail('INVALID_CANDLE', 'An option premium candle has high below low.');
    }
  }
  const lastTsMs = new Date(list[list.length - 1].ts).getTime();
  if (lastTsMs > nowMs) {
    return fail('CANDLE_TIMESTAMP_IN_FUTURE', 'The last option premium candle is after the decision time.');
  }
  if (lastTsMs + intervalMs > nowMs) {
    return fail('CANDLE_NOT_CLOSED', 'The last option premium candle has not closed at the decision time.');
  }
  const freshness = classifyCandle(list[list.length - 1].ts, nowDate, maxCandleAgeSeconds);
  if (freshness.status !== 'FRESH') {
    return fail('STALE_CANDLE', `The latest completed option premium candle is stale (${Math.round(freshness.ageSeconds ?? 0)}s old; limit ${maxCandleAgeSeconds}s).`);
  }

  const closes = list.map((candle) => Number(candle.close));
  const indicators = computeIndicatorSet(list);
  // Bollinger middle band is also exposed in computeIndicatorSet; keep a local
  // fallback so the strategy works with any candle list shape.
  const lastClose = closes[closes.length - 1];
  const bbMiddle = indicators.bb_middle_20 ?? bollingerBands(closes, STRATEGY_SETTINGS.bollinger_period, STRATEGY_SETTINGS.bollinger_stddev).middle[closes.length - 1] ?? null;
  const check = premiumMomentumConditionsFromIndicators({
    last_close: lastClose,
    supertrend_10_3: indicators.supertrend_10_3,
    vwap: indicators.vwap,
    bb_middle_20: bbMiddle,
    macd_signal: indicators.macd_signal,
  });
  if (!finite(check.values.close) || !finite(check.values.supertrend_10_3) || !finite(check.values.vwap)
    || !finite(check.values.bb_middle_20) || !finite(check.values.macd_signal)) {
    return fail('INDICATORS_UNAVAILABLE', 'Option premium indicators are not fully available from the completed candles.');
  }

  const reasons = check.failed_conditions.map((key) => conditionDetail(key, check.values));
  const signal = check.signal;
  return {
    ...result,
    signal,
    data_ok: true,
    data_status: 'OK',
    last_candle_at: new Date(list[list.length - 1].ts).toISOString(),
    conditions: check.conditions,
    failed_conditions: check.failed_conditions,
    values: check.values,
    indicators: {
      last_close: round(lastClose),
      supertrend_10_3: round(indicators.supertrend_10_3),
      supertrend_direction: indicators.supertrend_direction ?? null,
      vwap: round(indicators.vwap),
      bb_middle_20: round(bbMiddle),
      bb_upper_20: round(indicators.bb_upper_20),
      bb_lower_20: round(indicators.bb_lower_20),
      macd: round(indicators.macd),
      macd_signal: round(indicators.macd_signal),
      macd_histogram: round(indicators.macd_histogram),
      premium_momentum_5_pct: round(indicators.premium_momentum_5_pct),
    },
    reason: signal
      ? `${STRATEGY_NAME}: all four premium conditions passed on the ${safeSide} premium candles.`
      : `${STRATEGY_NAME}: ${safeSide} premium conditions failed: ${reasons.join(' ')}`,
    reasons,
  };
}
