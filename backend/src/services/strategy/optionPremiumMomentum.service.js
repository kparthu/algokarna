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
  macd_line_min: 1,
});
// Older strategy versions use only the base price conditions plus the MACD
// signal line above +1. Versions with entry.macd_all_positive = true also
// require the MACD line above +1, the MACD line above its signal line, and
// the histogram above 0.
const BASE_CONDITION_KEYS = Object.freeze([
  'close_above_supertrend',
  'close_above_vwap',
  'close_above_bb_middle',
  'macd_signal_above_one',
]);
export const STRATEGY_CONDITION_KEYS = Object.freeze([
  'close_above_supertrend',
  'close_above_vwap',
  'close_above_bb_middle',
  'macd_above_one',
  'macd_above_signal',
  'macd_histogram_above_zero',
]);
const BASE_CONFIRMATION_CHECK_KEYS = Object.freeze([
  'green_candle',
  'higher_high',
  'low_above_supertrend',
  'low_above_vwap',
  'low_above_bb_middle',
  'macd_signal_above_one',
]);
export const CONFIRMATION_CHECK_KEYS = Object.freeze([
  'green_candle',
  'higher_high',
  'low_above_supertrend',
  'low_above_vwap',
  'low_above_bb_middle',
  'macd_above_one',
  'macd_above_signal',
  'macd_histogram_above_zero',
]);
export function premiumMomentumConditionKeys(macdAllPositive = false) {
  return macdAllPositive ? STRATEGY_CONDITION_KEYS : BASE_CONDITION_KEYS;
}
export function confirmationCheckKeys(macdAllPositive = false) {
  return macdAllPositive ? CONFIRMATION_CHECK_KEYS : BASE_CONFIRMATION_CHECK_KEYS;
}

function round(value, digits = 4) {
  if (value == null || !Number.isFinite(Number(value))) return null;
  return Number(Number(value).toFixed(digits));
}

function finite(value) {
  return value != null && Number.isFinite(Number(value));
}

// Pure condition check over an indicator set. Reused by the backtest registry
// so there is one rule definition. Price close must be above Supertrend, VWAP
// and Bollinger middle. The MACD signal line must be above +1 (strict). With
// macdAllPositive, the MACD line must be above +1 and above its signal line,
// and the histogram must be above 0. The default is the current full rule;
// stored older versions pass false.
export function premiumMomentumConditionsFromIndicators(indicators = {}, { macdAllPositive = true } = {}) {
  const close = finite(indicators.last_close) ? Number(indicators.last_close) : null;
  const supertrendValue = finite(indicators.supertrend_10_3) ? Number(indicators.supertrend_10_3) : null;
  const vwapValue = finite(indicators.vwap) ? Number(indicators.vwap) : null;
  const bbMiddle = finite(indicators.bb_middle_20) ? Number(indicators.bb_middle_20) : null;
  const macd = finite(indicators.macd) ? Number(indicators.macd) : null;
  const macdSignal = finite(indicators.macd_signal) ? Number(indicators.macd_signal) : null;
  const macdHistogram = finite(indicators.macd_histogram) ? Number(indicators.macd_histogram) : null;
  const evaluated = {
    close_above_supertrend: close != null && supertrendValue != null && close > supertrendValue,
    close_above_vwap: close != null && vwapValue != null && close > vwapValue,
    close_above_bb_middle: close != null && bbMiddle != null && close > bbMiddle,
    macd_above_one: macd != null && macd > STRATEGY_SETTINGS.macd_line_min,
    macd_above_signal: macd != null && macdSignal != null && macd > macdSignal,
    macd_signal_above_one: macdSignal != null && macdSignal > STRATEGY_SETTINGS.macd_signal_min,
    macd_histogram_above_zero: macdHistogram != null && macdHistogram > 0,
  };
  const keys = premiumMomentumConditionKeys(macdAllPositive);
  const conditions = {};
  for (const key of keys) conditions[key] = evaluated[key];
  const failed = keys.filter((key) => !conditions[key]);
  return {
    conditions,
    failed_conditions: failed,
    signal: failed.length === 0,
    values: {
      close,
      supertrend_10_3: supertrendValue,
      vwap: vwapValue,
      bb_middle_20: bbMiddle,
      macd,
      macd_signal: macdSignal,
      macd_histogram: macdHistogram,
    },
  };
}

function confirmationDetail(key, detail) {
  switch (key) {
    case 'green_candle':
      return `Confirmation candle is not green (open ₹${round(detail.open)}, close ₹${round(detail.close)}).`;
    case 'higher_high':
      return `Confirmation candle high ₹${round(detail.high)} is not higher than the signal candle high ₹${round(detail.signal_high)}.`;
    case 'low_above_supertrend':
      return `Confirmation candle low ₹${round(detail.low)} is not above Supertrend (10, 3) ₹${round(detail.supertrend_10_3)}.`;
    case 'low_above_vwap':
      return `Confirmation candle low ₹${round(detail.low)} is not above VWAP ₹${round(detail.vwap)}.`;
    case 'low_above_bb_middle':
      return `Confirmation candle low ₹${round(detail.low)} is not above the Bollinger (20, 2) middle band ₹${round(detail.bb_middle_20)}.`;
    case 'macd_above_one':
      return `Confirmation candle MACD (12, 26, 9) line ${round(detail.macd)} is not strictly above +1.`;
    case 'macd_above_signal':
      return `Confirmation candle MACD (12, 26, 9) line ${round(detail.macd)} is not above the signal line ${round(detail.macd_signal)}.`;
    case 'macd_signal_above_one':
      return `Confirmation candle MACD (12, 26, 9) signal line ${round(detail.macd_signal)} is not strictly above +1.`;
    case 'macd_histogram_above_zero':
      return `Confirmation candle MACD (12, 26, 9) histogram ${round(detail.macd_histogram)} is not above 0.`;
    default:
      return `${key} failed.`;
  }
}

// Confirmation candle rule: the candle right after the signal candle must be
// green, make a higher high, keep its low above Supertrend, VWAP and Bollinger
// middle, and keep the MACD signal line above +1. With macdAllPositive it must
// also keep the MACD line above +1 and above its signal line, and the histogram
// above 0. Pure and deterministic.
export function evaluateConfirmationCandle({ signalCandle, confirmationCandle, indicators = {}, macdAllPositive = true } = {}) {
  const open = finite(confirmationCandle?.open) ? Number(confirmationCandle.open) : null;
  const high = finite(confirmationCandle?.high) ? Number(confirmationCandle.high) : null;
  const low = finite(confirmationCandle?.low) ? Number(confirmationCandle.low) : null;
  const close = finite(confirmationCandle?.close) ? Number(confirmationCandle.close) : null;
  const signalHigh = finite(signalCandle?.high) ? Number(signalCandle.high) : null;
  const supertrendValue = finite(indicators.supertrend_10_3) ? Number(indicators.supertrend_10_3) : null;
  const vwapValue = finite(indicators.vwap) ? Number(indicators.vwap) : null;
  const bbMiddle = finite(indicators.bb_middle_20) ? Number(indicators.bb_middle_20) : null;
  const macd = finite(indicators.macd) ? Number(indicators.macd) : null;
  const macdSignal = finite(indicators.macd_signal) ? Number(indicators.macd_signal) : null;
  const macdHistogram = finite(indicators.macd_histogram) ? Number(indicators.macd_histogram) : null;
  const evaluated = {
    green_candle: open != null && close != null && close > open,
    higher_high: high != null && signalHigh != null && high > signalHigh,
    low_above_supertrend: low != null && supertrendValue != null && low > supertrendValue,
    low_above_vwap: low != null && vwapValue != null && low > vwapValue,
    low_above_bb_middle: low != null && bbMiddle != null && low > bbMiddle,
    macd_above_one: macd != null && macd > STRATEGY_SETTINGS.macd_line_min,
    macd_above_signal: macd != null && macdSignal != null && macd > macdSignal,
    macd_signal_above_one: macdSignal != null && macdSignal > STRATEGY_SETTINGS.macd_signal_min,
    macd_histogram_above_zero: macdHistogram != null && macdHistogram > 0,
  };
  const keys = confirmationCheckKeys(macdAllPositive);
  const checks = {};
  for (const key of keys) checks[key] = evaluated[key];
  const failed = keys.filter((key) => !checks[key]);
  return {
    checks,
    failed_checks: failed,
    passed: failed.length === 0,
    detail: {
      open, high, low, close, signal_high: signalHigh,
      supertrend_10_3: supertrendValue, vwap: vwapValue, bb_middle_20: bbMiddle,
      macd, macd_signal: macdSignal, macd_histogram: macdHistogram,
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
    case 'macd_above_one':
      return `MACD (12, 26, 9) line ${round(values.macd)} is not strictly above +1.`;
    case 'macd_above_signal':
      return `MACD (12, 26, 9) line ${round(values.macd)} is not above the signal line ${round(values.macd_signal)}.`;
    case 'macd_signal_above_one':
      return `MACD (12, 26, 9) signal line ${round(values.macd_signal)} is not strictly above +1.`;
    case 'macd_histogram_above_zero':
      return `MACD (12, 26, 9) histogram ${round(values.macd_histogram)} is not above 0.`;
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
  requireConfirmation = false,
  macdAllPositive = false,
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
    conditions: Object.fromEntries(premiumMomentumConditionKeys(macdAllPositive).map((key) => [key, false])),
    failed_conditions: [...premiumMomentumConditionKeys(macdAllPositive)],
    values: { close: null, supertrend_10_3: null, vwap: null, bb_middle_20: null, macd: null, macd_signal: null, macd_histogram: null },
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
    macd: indicators.macd,
    macd_signal: indicators.macd_signal,
    macd_histogram: indicators.macd_histogram,
  }, { macdAllPositive });
  if (!finite(check.values.close) || !finite(check.values.supertrend_10_3) || !finite(check.values.vwap)
    || !finite(check.values.bb_middle_20) || !finite(check.values.macd)
    || !finite(check.values.macd_signal) || !finite(check.values.macd_histogram)) {
    return fail('INDICATORS_UNAVAILABLE', 'Option premium indicators are not fully available from the completed candles.');
  }

  let reasons = check.failed_conditions.map((key) => conditionDetail(key, check.values));
  let signal = check.signal;
  let conditions = check.conditions;
  let failedConditions = check.failed_conditions;
  let values = check.values;
  let confirmation = null;
  const macdText = macdAllPositive
    ? 'including MACD line above +1 and above its signal line, and histogram above 0'
    : 'including the MACD signal line above +1';
  let reasonText = signal
    ? `${STRATEGY_NAME}: all premium conditions passed on the ${safeSide} premium candles, ${macdText}.`
    : `${STRATEGY_NAME}: ${safeSide} premium conditions failed: ${reasons.join(' ')}`;

  if (requireConfirmation) {
    // Confirmed entry: the second-to-last completed candle is the signal candle
    // (all four conditions on its close). The last completed candle is the
    // confirmation candle. Entry happens right after it closes.
    if (list.length < 2) {
      return fail('INSUFFICIENT_DATA', 'Need at least two completed option premium candles for confirmation.');
    }
    const signalCandles = list.slice(0, -1);
    const signalCandle = signalCandles[signalCandles.length - 1];
    const confirmationCandle = list[list.length - 1];
    const signalCloses = signalCandles.map((candle) => Number(candle.close));
    const signalIndicators = computeIndicatorSet(signalCandles);
    const signalBbMiddle = signalIndicators.bb_middle_20
      ?? bollingerBands(signalCloses, STRATEGY_SETTINGS.bollinger_period, STRATEGY_SETTINGS.bollinger_stddev).middle[signalCloses.length - 1]
      ?? null;
    const signalCheck = premiumMomentumConditionsFromIndicators({
      last_close: Number(signalCandle.close),
      supertrend_10_3: signalIndicators.supertrend_10_3,
      vwap: signalIndicators.vwap,
      bb_middle_20: signalBbMiddle,
      macd: signalIndicators.macd,
      macd_signal: signalIndicators.macd_signal,
      macd_histogram: signalIndicators.macd_histogram,
    }, { macdAllPositive });
    if (!finite(signalCheck.values.close) || !finite(signalCheck.values.supertrend_10_3) || !finite(signalCheck.values.vwap)
      || !finite(signalCheck.values.bb_middle_20) || !finite(signalCheck.values.macd)
      || !finite(signalCheck.values.macd_signal) || !finite(signalCheck.values.macd_histogram)) {
      return fail('INDICATORS_UNAVAILABLE', 'Option premium indicators are not fully available on the signal candle.');
    }
    const confirm = evaluateConfirmationCandle({
      signalCandle,
      confirmationCandle,
      indicators: {
        supertrend_10_3: indicators.supertrend_10_3,
        vwap: indicators.vwap,
        bb_middle_20: bbMiddle,
        macd: indicators.macd,
        macd_signal: indicators.macd_signal,
        macd_histogram: indicators.macd_histogram,
      },
      macdAllPositive,
    });
    confirmation = {
      required: true,
      passed: signalCheck.signal && confirm.passed,
      signal_candle_at: new Date(signalCandle.ts).toISOString(),
      confirmation_candle_at: new Date(confirmationCandle.ts).toISOString(),
      signal_conditions: signalCheck.conditions,
      signal_failed_conditions: signalCheck.failed_conditions,
      signal_values: {
        close: round(signalCheck.values.close),
        supertrend_10_3: round(signalCheck.values.supertrend_10_3),
        vwap: round(signalCheck.values.vwap),
        bb_middle_20: round(signalCheck.values.bb_middle_20),
        macd: round(signalCheck.values.macd),
        macd_signal: round(signalCheck.values.macd_signal),
        macd_histogram: round(signalCheck.values.macd_histogram),
      },
      checks: confirm.checks,
      failed_checks: confirm.failed_checks,
      candle: confirm.detail,
    };
    conditions = signalCheck.conditions;
    failedConditions = [...signalCheck.failed_conditions];
    values = signalCheck.values;
    signal = Boolean(confirmation.passed);
    if (!signalCheck.signal) {
      reasons = signalCheck.failed_conditions.map((key) => `Signal candle: ${conditionDetail(key, signalCheck.values)}`);
    } else {
      reasons = confirm.failed_checks.map((key) => confirmationDetail(key, confirm.detail));
    }
    if (signal) {
      reasonText = `${STRATEGY_NAME}: signal candle passed all premium conditions (${macdText}) and the next ${safeSide} premium candle confirmed the entry.`;
    } else if (!signalCheck.signal) {
      reasonText = `${STRATEGY_NAME}: ${safeSide} signal candle failed: ${reasons.join(' ')}`;
    } else {
      reasonText = `${STRATEGY_NAME}: ${safeSide} confirmation candle failed: ${reasons.join(' ')}`;
    }
  }

  return {
    ...result,
    signal,
    data_ok: true,
    data_status: 'OK',
    last_candle_at: new Date(list[list.length - 1].ts).toISOString(),
    conditions,
    failed_conditions: failedConditions,
    values,
    ...(confirmation ? { confirmation } : {}),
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
    reason: reasonText,
    reasons,
  };
}
