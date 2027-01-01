// Registry of strategy types available to the shared strategy-version engine.
// The baseline strategy is the existing shared engine. Option Premium Momentum
// is an additional strategy with its own rules; it does not change baseline
// behaviour and is evaluated by the same common decision pipeline.
import {
  STRATEGY_ID as PREMIUM_MOMENTUM_ID,
  STRATEGY_NAME as PREMIUM_MOMENTUM_NAME,
  STRATEGY_NUMERIC_ID as PREMIUM_MOMENTUM_NUMERIC_ID,
  STRATEGY_SETTINGS as PREMIUM_MOMENTUM_SETTINGS,
} from './optionPremiumMomentum.service.js';

export const BASELINE_STRATEGY_ID = 'baseline';
export const BASELINE_STRATEGY_NAME = 'Baseline Strategy';

export const STRATEGY_TYPES = Object.freeze([
  Object.freeze({
    id: BASELINE_STRATEGY_ID,
    name: BASELINE_STRATEGY_NAME,
    description: 'Existing shared strategy engine: NIFTY direction, option technical score and entry filters from the version definition.',
  }),
  Object.freeze({
    id: PREMIUM_MOMENTUM_ID,
    name: PREMIUM_MOMENTUM_NAME,
    numeric_id: PREMIUM_MOMENTUM_NUMERIC_ID,
    description: "Buys CE or PE when the selected option's own completed premium candle closes above Supertrend (10,3), VWAP and Bollinger middle (20,2), with MACD (12,26,9) line above +1, MACD line above its signal line, and histogram above 0. Same bullish premium rules for both sides.",
    settings: PREMIUM_MOMENTUM_SETTINGS,
  }),
]);

export function isKnownStrategyId(value) {
  return STRATEGY_TYPES.some((strategy) => strategy.id === value);
}

export function normalizeStrategyId(value) {
  if (value == null || value === '') return BASELINE_STRATEGY_ID;
  return String(value);
}

export function assertKnownStrategyId(value) {
  const id = normalizeStrategyId(value);
  if (!isKnownStrategyId(id)) {
    throw Object.assign(new Error(`Unknown strategy_id "${id}". Use one of: ${STRATEGY_TYPES.map((s) => s.id).join(', ')}.`), { status: 422 });
  }
  return id;
}

export function strategyInfo(value) {
  const id = normalizeStrategyId(value);
  return STRATEGY_TYPES.find((strategy) => strategy.id === id) ?? STRATEGY_TYPES[0];
}
