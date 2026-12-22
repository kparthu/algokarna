// Intelligent trailing-stop engine. Pure, deterministic and backtestable.
// Rules:
//  - trailing stop is based on the highest observed premium after entry
//  - it never moves backwards
//  - it never lowers the stop below the initial stop (never increases initial risk)
//  - it only activates after the configured activation premium
//  - it supports fixed %, gain-ratchet and volatility-adjusted (ATR) distances

export const TRAILING_MODES = ['fixed_pct', 'ratchet', 'volatility'];

export function roundTick(value, tickSize = 0.05) {
  if (value == null || !Number.isFinite(Number(value))) return null;
  const tick = Number(tickSize) > 0 ? Number(tickSize) : 0.05;
  return Math.round(Math.round(Number(value) / tick) * tick * 100) / 100;
}

// Compute the next trailing stop candidate. Never returns a lower stop than
// currentStop or initialStop.
export function computeTrailingStop({
  mode = 'fixed_pct',
  entry,
  initialStop = null,
  highest,
  currentStop = null,
  activationPrice = null,
  trailActivationPct = 20,
  breakevenActivationPct = null,
  breakevenPrice = null,
  trailingStopPct = 15,
  atr = null,
  atrMultiplier = 2,
  tickSize = 0.05,
}) {
  const entryValue = Number(entry);
  const highestValue = Number(highest);
  const baseStop = Number(initialStop ?? 0);
  const existing = currentStop == null ? null : Number(currentStop);
  if (!Number.isFinite(entryValue) || entryValue <= 0 || !Number.isFinite(highestValue)) {
    return { changed: false, stop: existing ?? (baseStop > 0 ? baseStop : null), candidate: null, reason: 'Invalid entry or highest premium.' };
  }
  const activation = activationPrice != null
    ? Number(activationPrice)
    : entryValue * (1 + Number(trailActivationPct) / 100);
  // Breakeven protection can arm before the trailing stop activates.
  let breakevenStop = null;
  const bePct = breakevenActivationPct == null ? null : Number(breakevenActivationPct);
  if (bePct != null && Number.isFinite(bePct) && bePct > 0
      && highestValue >= entryValue * (1 + bePct / 100)) {
    const beCandidate = roundTick(breakevenPrice != null ? Number(breakevenPrice) : entryValue, tickSize);
    if (beCandidate != null && beCandidate > (baseStop > 0 ? baseStop : 0)) breakevenStop = beCandidate;
  }
  if (highestValue < activation) {
    if (existing == null && breakevenStop != null) {
      return {
        changed: true,
        stop: breakevenStop,
        candidate: breakevenStop,
        activation_price: activation,
        reason: `Breakeven stop armed: highest ${highestValue} reached +${bePct}%.`,
        mode: 'breakeven',
      };
    }
    return {
      changed: false,
      stop: existing ?? (baseStop > 0 ? baseStop : null),
      candidate: null,
      activation_price: activation,
      reason: `Highest premium ${highestValue} has not reached trail activation ${Math.round(activation * 100) / 100}.`,
    };
  }
  let rawCandidate = null;
  let engineReason = null;
  if (mode === 'ratchet') {
    // Lock a share of the open profit: give back at most trailingStopPct% of the gain.
    const gain = highestValue - entryValue;
    rawCandidate = entryValue + gain * (1 - Number(trailingStopPct) / 100);
    engineReason = `Ratchet lock ${trailingStopPct}% give-back from highest ${highestValue}.`;
  } else if (mode === 'volatility') {
    const atrValue = Number(atr);
    if (atr == null || !Number.isFinite(atrValue) || atrValue <= 0) {
      return {
        changed: false,
        stop: existing ?? (baseStop > 0 ? baseStop : null),
        candidate: null,
        reason: 'ATR is unavailable; fixed stop-loss protection is kept.',
      };
    }
    rawCandidate = highestValue - Number(atrMultiplier) * atrValue;
    engineReason = `Volatility trail: highest ${highestValue} minus ${atrMultiplier} x ATR ${Math.round(atrValue * 100) / 100}.`;
  } else {
    rawCandidate = highestValue * (1 - Number(trailingStopPct) / 100);
    engineReason = `Fixed trail ${trailingStopPct}% below highest ${highestValue}.`;
  }
  const candidate = roundTick(rawCandidate, tickSize);
  const floor = Math.max(baseStop > 0 ? baseStop : 0, existing ?? 0, existing == null ? (breakevenStop ?? 0) : 0);
  const next = Math.max(candidate, floor);
  if (existing != null && next <= existing) {
    return {
      changed: false,
      stop: existing,
      candidate,
      activation_price: activation,
      reason: 'Trailing stop would not move forward; existing stop kept.',
    };
  }
  if (existing == null && baseStop > 0 && next <= baseStop) {
    return {
      changed: false,
      stop: baseStop,
      candidate,
      activation_price: activation,
      reason: 'Trailing stop is not above the initial stop; initial stop kept.',
    };
  }
  return {
    changed: true,
    stop: next,
    candidate,
    activation_price: activation,
    reason: engineReason,
    mode,
  };
}

// Test scenarios used by the backtest comparison. Never auto-selected.
export function trailingTestConfigs() {
  return [
    { key: 'fixed_15', mode: 'fixed_pct', trailing_stop_pct: 15 },
    { key: 'fixed_10', mode: 'fixed_pct', trailing_stop_pct: 10 },
    { key: 'fixed_8', mode: 'fixed_pct', trailing_stop_pct: 8 },
    { key: 'fixed_7', mode: 'fixed_pct', trailing_stop_pct: 7 },
    { key: 'volatility_1_5', mode: 'volatility', atr_multiplier: 1.5, trailing_stop_pct: 15 },
    { key: 'volatility_2', mode: 'volatility', atr_multiplier: 2, trailing_stop_pct: 15 },
    { key: 'volatility_2_5', mode: 'volatility', atr_multiplier: 2.5, trailing_stop_pct: 15 },
    { key: 'ratchet_25', mode: 'ratchet', trailing_stop_pct: 25 },
  ];
}
