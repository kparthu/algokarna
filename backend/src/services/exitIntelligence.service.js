// Trade exit intelligence. Hard risk limits (initial stop, trailing stop) always
// take precedence over analytical exit signals.
// Monitors: initial stop-loss, dynamic trailing stop, underlying trend reversal,
// option momentum deterioration, volatility contraction, max holding duration and
// mandatory end-of-day exit.

import { istParts } from '../lib/time.js';

function round(value, digits = 2) {
  if (value == null || !Number.isFinite(Number(value))) return null;
  return Number(Number(value).toFixed(digits));
}

function minutesOf(timeText) {
  const [h, m] = String(timeText || '15:05').split(':').map(Number);
  return (Number.isFinite(h) ? h : 15) * 60 + (Number.isFinite(m) ? m : 5);
}

export function isEndOfDay(now = new Date(), eodExitTime = '15:05') {
  const parts = istParts(now);
  return parts.hour * 60 + parts.minute >= minutesOf(eodExitTime);
}

export function holdingMinutes(position, now = new Date()) {
  const opened = position?.opened_at ? new Date(position.opened_at).getTime() : null;
  if (opened == null || !Number.isFinite(opened)) return null;
  return Math.max(0, (new Date(now).getTime() - opened) / 60_000);
}

// Pure decision function.
export function evaluateExitIntelligence({
  position,
  price,
  highest = null,
  trailingStop = null,
  now = new Date(),
  limits = {},
  context = {},
}) {
  const side = position?.option_type === 'PE' ? 'PE' : 'CE';
  const entry = Number(position?.entry_price);
  const initialStop = Number(position?.initial_stop_loss ?? position?.stop_loss ?? 0);
  const trail = trailingStop ?? (position?.trailing_stop == null ? null : Number(position.trailing_stop));
  const effectiveStop = Math.max(initialStop || 0, trail == null ? 0 : trail);
  const target = position?.target == null ? Infinity : Number(position.target);
  const current = Number(price);
  const reasons = [];

  // 1. Hard stop-loss / trailing stop (highest priority).
  if (Number.isFinite(current) && effectiveStop > 0 && current <= effectiveStop) {
    const isBreakeven = trail != null && trail > initialStop && trail <= entry;
    const isTrailing = !isBreakeven && trail != null && trail >= initialStop;
    return {
      action: 'EXIT',
      reason: isBreakeven ? 'BREAKEVEN_STOP' : (isTrailing ? 'TRAILING_STOP' : 'STOP_LOSS'),
      priority: 'HARD_RISK',
      effective_stop: round(effectiveStop),
      reasons: [isBreakeven
        ? `Price ${round(current)} reached breakeven stop ${round(effectiveStop)}.`
        : (isTrailing
          ? `Price ${round(current)} reached trailing stop ${round(effectiveStop)}.`
          : `Price ${round(current)} reached initial stop ${round(effectiveStop)}.`)],
    };
  }
  // 2. Target.
  if (Number.isFinite(current) && current >= target) {
    return { action: 'EXIT', reason: 'TARGET', priority: 'HARD_TARGET', effective_stop: round(effectiveStop), reasons: [`Price ${round(current)} reached target ${round(target)}.`] };
  }
  // 3. Maximum holding duration.
  const held = holdingMinutes(position, now);
  if (limits.max_holding_minutes != null && held != null && held >= Number(limits.max_holding_minutes)) {
    reasons.push(`Position held ${Math.round(held)} minutes (limit ${limits.max_holding_minutes}).`);
    return { action: 'EXIT', reason: 'MAX_HOLDING_DURATION', priority: 'TIME_LIMIT', effective_stop: round(effectiveStop), reasons };
  }
  // 4. Mandatory end-of-day exit.
  if (isEndOfDay(now, limits.eod_exit_time || '15:05')) {
    reasons.push(`End-of-day exit time ${limits.eod_exit_time || '15:05'} IST reached.`);
    return { action: 'EXIT', reason: 'EOD_EXIT', priority: 'MANDATORY_EOD', effective_stop: round(effectiveStop), reasons };
  }

  // Analytical exits (only after hard limits).
  const nifty = context.niftyAnalysis ?? null;
  const optionIndicators = context.optionIndicators ?? null;
  const premiumMomentum = optionIndicators?.premium_momentum_5_pct ?? context.premiumMomentum ?? null;
  const atrNow = optionIndicators?.atr14 ?? null;
  const atrPrev = context.atrPrev ?? null;

  // 5. Underlying trend reversal against the position side.
  if (nifty && nifty.status === 'READY' && nifty.direction && nifty.direction !== 'neutral') {
    const against = (side === 'CE' && nifty.direction === 'bearish') || (side === 'PE' && nifty.direction === 'bullish');
    const supertrendAgainst = nifty.indicators?.supertrend_direction === (side === 'CE' ? -1 : 1);
    if (against && supertrendAgainst) {
      reasons.push(`NIFTY ${nifty.direction} with Supertrend flipped against ${side}.`);
      return { action: 'EXIT', reason: 'UNDERLYING_TREND_REVERSAL', priority: 'ANALYTICAL', effective_stop: round(effectiveStop), reasons };
    }
  }

  // 6. Option premium momentum deterioration.
  if (premiumMomentum != null && premiumMomentum <= -3) {
    reasons.push(`Premium 5-bar momentum deteriorated to ${round(premiumMomentum)}%.`);
    return { action: 'EXIT', reason: 'OPTION_MOMENTUM_DETERIORATION', priority: 'ANALYTICAL', effective_stop: round(effectiveStop), reasons };
  }

  // 7. Volatility contraction after entry (premium stagnates while volatility drops).
  if (atrNow != null && atrPrev != null && atrPrev > 0 && atrNow < atrPrev * 0.65) {
    const inProfit = Number.isFinite(current) && current > entry;
    if (!inProfit) {
      reasons.push(`Premium ATR contracted from ${round(atrPrev)} to ${round(atrNow)} without a gain.`);
      return { action: 'EXIT', reason: 'VOLATILITY_CONTRACTION', priority: 'ANALYTICAL', effective_stop: round(effectiveStop), reasons };
    }
  }

  return {
    action: 'HOLD',
    reason: null,
    priority: 'NONE',
    effective_stop: round(effectiveStop),
    holding_minutes: round(held, 1),
    reasons: reasons.length ? reasons : ['No exit condition met.'],
  };
}
