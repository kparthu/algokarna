// Separated analytical engines:
//  A. NIFTY direction engine lives in regime.service.js (analyzeUnderlying).
//  B. Option premium engine (this file): the option's own price behaviour,
//     independent from NIFTY direction.
//  C. Market condition engine (this file): trend continuation, sideways, high/low
//     volatility, sudden reversal and premium decay.

import { computeIndicatorSet, atr } from '../../lib/indicators.js';
import { config } from '../../config.js';

function round(value, digits = 2) {
  if (value == null || !Number.isFinite(Number(value))) return null;
  return Number(Number(value).toFixed(digits));
}

// Standard deviation of percentage closes (premium volatility) and ATR%.
export function premiumVolatility(candles) {
  if (!candles || candles.length < 6) return { status: 'UNAVAILABLE', stdev_pct: null, atr_pct: null };
  const returns = [];
  for (let i = 1; i < candles.length; i += 1) {
    const prev = Number(candles[i - 1].close);
    const cur = Number(candles[i].close);
    if (prev > 0) returns.push(((cur - prev) / prev) * 100);
  }
  const recent = returns.slice(-20);
  const mean = recent.reduce((a, b) => a + b, 0) / Math.max(1, recent.length);
  const variance = recent.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, recent.length);
  const atrSeries = atr(candles, 14);
  const lastAtr = atrSeries[atrSeries.length - 1];
  const lastClose = Number(candles[candles.length - 1].close);
  return {
    status: 'CALCULATED',
    stdev_pct: round(Math.sqrt(variance)),
    atr: lastAtr == null ? null : round(lastAtr),
    atr_pct: lastAtr != null && lastClose > 0 ? round((lastAtr / lastClose) * 100) : null,
  };
}

// B. OPTION PREMIUM ENGINE.
// Uses only the option's own quotes and completed candles. NIFTY direction is
// reported as a separate comparison, never as a substitute for premium strength.
export function analyzeOptionPremium({ candles = [], quote = null, optionType = 'CE', now = new Date() } = {}) {
  const count = candles.length;
  const readiness = count >= config.optionCandleLookback ? 'READY' : 'INSUFFICIENT_DATA';
  const indicators = count ? computeIndicatorSet(candles) : {};
  const vol = premiumVolatility(candles);
  const momentum = indicators.premium_momentum_5_pct ?? null;
  const price = indicators.last_close ?? null;
  let direction = 'UNKNOWN';
  if (momentum != null) direction = momentum > 0.25 ? 'RISING' : momentum < -0.25 ? 'FALLING' : 'FLAT';
  const emaAligned = indicators.ema7 != null && indicators.ema21 != null ? indicators.ema7 > indicators.ema21 : null;
  const vwapOk = price != null && indicators.vwap != null ? price > indicators.vwap : null;
  const spreadPct = quote?.bid != null && quote?.ask != null && quote.bid > 0 && quote.ask > 0
    ? ((quote.ask - quote.bid) / ((quote.ask + quote.bid) / 2)) * 100
    : null;
  const greeks = {
    iv: quote?.impliedVolatility ?? quote?.iv ?? null,
    delta: quote?.delta ?? null,
    gamma: quote?.gamma ?? null,
    theta: quote?.theta ?? null,
    vega: quote?.vega ?? null,
  };
  const greeksStatus = greeks.iv == null && greeks.delta == null ? 'UNAVAILABLE' : 'CALCULATED';
  const reasons = [];
  if (count < config.optionCandleLookback) reasons.push(`Only ${count}/${config.optionCandleLookback} completed premium candles.`);
  if (momentum == null) reasons.push('Premium momentum is unavailable.');
  else reasons.push(`Premium 5-bar momentum ${round(momentum)}%.`);
  if (spreadPct == null) reasons.push('Bid-ask spread is unavailable.');
  else reasons.push(`Bid-ask spread ${round(spreadPct)}%.`);
  reasons.push(greeksStatus === 'CALCULATED' ? 'Broker Greeks available.' : 'Broker Greeks unavailable; no Greeks estimated.');

  return {
    option_type: optionType,
    status: readiness,
    premium_direction: direction,
    premium_strength_score: premiumStrengthScore({ momentum, emaAligned, vwapOk, volumeRatio: indicators.volume_ratio20, rsi: indicators.rsi14 }),
    momentum_pct: round(momentum),
    rsi14: round(indicators.rsi14),
    ema: { ema7: round(indicators.ema7), ema21: round(indicators.ema21), aligned_bullish: emaAligned },
    vwap: round(indicators.vwap),
    above_vwap: vwapOk,
    volume_ratio20: round(indicators.volume_ratio20),
    volume_acceleration_pct: round(indicators.volume_acceleration_pct),
    premium_volatility: vol,
    spread_pct: round(spreadPct),
    open_interest: quote?.openInterest ?? null,
    change_in_open_interest: quote?.changeInOpenInterest ?? null,
    greeks,
    greeks_status: greeksStatus,
    indicators,
    reasons,
    calculated_at: new Date(now).toISOString(),
  };
}

export function premiumStrengthScore({ momentum, emaAligned, vwapOk, volumeRatio, rsi }) {
  let score = 0;
  if (momentum != null) score += Math.max(0, Math.min(35, momentum > 0 ? 20 + momentum * 2 : 10 + momentum * 2));
  else score += 10;
  if (emaAligned === true) score += 15;
  if (vwapOk === true) score += 15;
  if (volumeRatio != null && volumeRatio >= 1) score += 10;
  if (rsi != null && rsi >= 50 && rsi <= 75) score += 10;
  return Math.max(0, Math.min(100, Math.round(score)));
}

function pctChange(a, b) {
  if (a == null || b == null || !Number.isFinite(Number(a)) || Number(a) === 0) return null;
  return ((Number(b) - Number(a)) / Number(a)) * 100;
}

function recentReturnPct(candles, bars) {
  if (!candles || candles.length <= bars) return null;
  return pctChange(candles[candles.length - 1 - bars].close, candles[candles.length - 1].close);
}

// C. MARKET CONDITION ENGINE.
export function classifyMarketCondition({ niftyAnalysis = null, niftyCandles = [], optionPremium = null, premiumCandles = [], now = new Date() } = {}) {
  const reasons = [];
  const volatilityState = niftyAnalysis?.volatility ?? 'UNKNOWN';
  const niftyIndicators = niftyAnalysis?.indicators ?? {};
  const adx = niftyIndicators.adx14 ?? null;
  const niftyLast3 = recentReturnPct(niftyCandles, 3);
  const niftyPrior5 = recentReturnPct(niftyCandles, 8);
  const premiumLast3 = recentReturnPct(premiumCandles, 3);
  const premiumPrior5 = recentReturnPct(premiumCandles, 8);
  const premiumMomentum = optionPremium?.momentum_pct ?? null;
  const premiumVol = optionPremium?.premium_volatility?.stdev_pct ?? null;

  let condition = 'UNCLEAR';
  let confidence = 0;

  const suddenNiftyReversal = niftyLast3 != null && niftyPrior5 != null
    && Math.sign(niftyLast3) !== Math.sign(niftyPrior5) && Math.abs(niftyLast3) >= 0.25;
  const suddenPremiumReversal = premiumLast3 != null && premiumPrior5 != null
    && Math.sign(premiumLast3) !== Math.sign(premiumPrior5) && Math.abs(premiumLast3) >= 3;
  const suddenReversal = suddenNiftyReversal || suddenPremiumReversal;

  const premiumDecay = premiumMomentum != null && premiumMomentum <= -1.5
    && (niftyAnalysis?.direction === 'neutral' || (adx != null && adx < 20))
    && (premiumVol == null || premiumVol < 2.5);

  if (suddenReversal) {
    condition = 'SUDDEN_REVERSAL';
    confidence = 70;
    reasons.push(suddenNiftyReversal
      ? `NIFTY moved ${round(niftyLast3)}% over 3 bars against the prior ${round(niftyPrior5)}% move.`
      : `Premium moved ${round(premiumLast3)}% over 3 bars against the prior ${round(premiumPrior5)}% move.`);
  } else if (premiumDecay) {
    condition = 'PREMIUM_DECAY';
    confidence = 65;
    reasons.push(`Premium momentum ${round(premiumMomentum)}% is falling while NIFTY trend strength is weak.`);
  } else if (volatilityState === 'HIGH' || (premiumVol != null && premiumVol >= 4)) {
    condition = 'HIGH_VOLATILITY';
    confidence = 65;
    reasons.push(`Volatility is high (NIFTY ATR ${round(niftyAnalysis?.atr_pct)}%, premium stdev ${round(premiumVol)}%).`);
  } else if (adx != null && adx >= 20 && niftyAnalysis?.direction && niftyAnalysis.direction !== 'neutral'
    && (premiumMomentum == null || premiumMomentum > 0)) {
    condition = 'TREND_CONTINUATION';
    confidence = Math.min(85, Math.round(adx + 25));
    reasons.push(`ADX ${round(adx)} with NIFTY ${niftyAnalysis.direction} and positive premium momentum ${round(premiumMomentum)}%.`);
  } else if (volatilityState === 'LOW' || (premiumVol != null && premiumVol < 1)) {
    condition = 'LOW_VOLATILITY';
    confidence = 60;
    reasons.push(`Volatility is low (NIFTY ATR ${round(niftyAnalysis?.atr_pct)}%, premium stdev ${round(premiumVol)}%).`);
  } else if ((adx != null && adx < 20) || niftyAnalysis?.output === 'NEUTRAL' || niftyAnalysis?.output === 'CONFLICTING_DATA') {
    condition = 'SIDEWAYS';
    confidence = 60;
    reasons.push(adx != null ? `ADX ${round(adx)} is below 20; no clear trend.` : 'No clear trend direction from the indicator families.');
  } else if (niftyAnalysis?.direction && niftyAnalysis.direction !== 'neutral') {
    condition = 'TREND_MIXED';
    confidence = 45;
    reasons.push(`NIFTY reads ${niftyAnalysis.direction} but trend strength is not confirmed.`);
  } else {
    reasons.push('Market condition is unclear.');
  }

  return {
    condition,
    confidence,
    volatility: volatilityState,
    premium_volatility_pct: round(premiumVol),
    adx14: round(adx),
    trend_continuation: condition === 'TREND_CONTINUATION',
    sideways: condition === 'SIDEWAYS' || condition === 'TREND_MIXED',
    high_volatility: condition === 'HIGH_VOLATILITY',
    low_volatility: condition === 'LOW_VOLATILITY',
    sudden_reversal: condition === 'SUDDEN_REVERSAL',
    premium_decay: premiumDecay,
    metrics: {
      nifty_return_3bar_pct: round(niftyLast3),
      nifty_return_8bar_pct: round(niftyPrior5),
      premium_return_3bar_pct: round(premiumLast3),
      premium_return_8bar_pct: round(premiumPrior5),
      premium_momentum_pct: round(premiumMomentum),
    },
    reasons,
    calculated_at: new Date(now).toISOString(),
  };
}
