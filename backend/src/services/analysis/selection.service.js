import { config } from '../../config.js';
import { getStoredCandles } from '../market/candle.service.js';
import { getLatestQuoteWithFreshness } from '../market/tick.service.js';
import { analyzeOptionContract, evaluateAffordability } from './optionAnalysis.service.js';
import { roundTripCharges } from '../../lib/charges.js';
import { buildPositionPlan } from '../risk.service.js';
import { evaluateOptionPremiumMomentum, STRATEGY_ID as OPTION_PREMIUM_MOMENTUM_ID } from '../strategy/optionPremiumMomentum.service.js';
import { BASELINE_STRATEGY_ID } from '../strategy/strategyRegistry.service.js';

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function round(value, digits = 2) {
  if (value == null || !Number.isFinite(Number(value))) return null;
  return Number(Number(value).toFixed(digits));
}

function limitValue(overrides, key, fallback) {
  const raw = overrides?.[key];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

// Defaults come from environment config. A resolved strategy version supplies
// the same keys through optionLimits, so PAPER and LIVE use one filter set.
function selectionLimits(overrides = null) {
  return {
    minPremium: limitValue(overrides, 'minPremium', config.optionMinPremium),
    maxPremium: limitValue(overrides, 'maxPremium', config.optionMaxPremium),
    maxOtmPct: limitValue(overrides, 'maxOtmPct', config.optionMaxOtmPct),
    maxBreakevenMovePct: limitValue(overrides, 'maxBreakevenMovePct', config.optionMaxBreakevenMovePct),
    minDaysToExpiry: limitValue(overrides, 'minDaysToExpiry', config.optionMinDaysToExpiry),
    minAbsDelta: limitValue(overrides, 'minAbsDelta', config.optionMinAbsDelta),
    maxAbsDelta: limitValue(overrides, 'maxAbsDelta', config.optionMaxAbsDelta),
    maxSpreadPct: limitValue(overrides, 'maxSpreadPct', config.optionMaxSpreadPct),
    minVolume: limitValue(overrides, 'minVolume', config.optionMinVolume),
    minOpenInterest: limitValue(overrides, 'minOpenInterest', config.optionMinOpenInterest),
  };
}

// Mandatory filter: executable premium must exist. A fixed band applies only
// when set in the environment (value > 0). Otherwise affordability is the only
// premium limit, so an expensive contract is simply not chosen.
export function evaluatePremiumRange({ quote, limits = selectionLimits() }) {
  const raw = quote?.ask ?? quote?.ltp ?? null;
  const premium = raw == null ? null : Number(raw);
  const min = Number(limits.minPremium) > 0 ? Number(limits.minPremium) : 0;
  const max = Number(limits.maxPremium) > 0 ? Number(limits.maxPremium) : 0;
  const reasons = [];
  if (premium == null || !Number.isFinite(premium) || premium <= 0) {
    reasons.push('Executable premium is unavailable.');
  } else if ((min > 0 && premium < min) || (max > 0 && premium > max)) {
    const band = min > 0 && max > 0 ? `₹${min}–₹${max}` : (max > 0 ? `up to ₹${max}` : `from ₹${min}`);
    reasons.push(`Premium ₹${premium.toFixed(2)} is outside the configured range ${band}.`);
  }
  return {
    ok: reasons.length === 0,
    reasons,
    premium: premium != null && Number.isFinite(premium) ? round(premium) : null,
    min,
    max,
  };
}

// Mandatory filter: strike must be suitable, not deep out of the money.
export function evaluateStrikeSuitability({
  side, strike, spot, expiry, now = new Date(), quote, limits = selectionLimits(),
}) {
  const reasons = [];
  const strikeValue = strike == null ? null : Number(strike);
  const spotValue = spot == null ? null : Number(spot);
  const hasStrike = strikeValue != null && Number.isFinite(strikeValue) && strikeValue > 0;
  const hasSpot = spotValue != null && Number.isFinite(spotValue) && spotValue > 0;
  const premiumValue = quote?.ask ?? quote?.ltp ?? null;
  const premium = premiumValue == null ? null : Number(premiumValue);
  let otmPct = null;
  let distancePct = null;
  let moneyness = 'UNKNOWN';
  let breakeven = null;
  let breakevenMovePct = null;
  let daysToExpiry = null;

  if (!hasStrike) reasons.push('Strike price is unavailable.');
  if (!hasSpot) reasons.push('NIFTY spot price is unavailable; moneyness cannot be checked.');

  if (hasStrike && hasSpot) {
    const signedPct = side === 'CE'
      ? ((strikeValue - spotValue) / spotValue) * 100
      : ((spotValue - strikeValue) / spotValue) * 100;
    otmPct = Math.max(0, signedPct);
    distancePct = (Math.abs(strikeValue - spotValue) / spotValue) * 100;
    moneyness = signedPct > 0.05 ? 'OTM' : signedPct < -0.05 ? 'ITM' : 'ATM';
    if (otmPct > limits.maxOtmPct) {
      reasons.push(`Strike is ${otmPct.toFixed(2)}% out of the money (limit ${limits.maxOtmPct}%).`);
    }
    if (premium != null && Number.isFinite(premium) && premium > 0) {
      breakeven = side === 'CE' ? strikeValue + premium : strikeValue - premium;
      breakevenMovePct = (Math.abs(breakeven - spotValue) / spotValue) * 100;
      if (breakevenMovePct > limits.maxBreakevenMovePct) {
        reasons.push(`Breakeven needs a ${breakevenMovePct.toFixed(2)}% NIFTY move (limit ${limits.maxBreakevenMovePct}%).`);
      }
    }
  }

  if (expiry) {
    const expiryEnd = new Date(`${expiry}T15:30:00+05:30`).getTime();
    if (Number.isFinite(expiryEnd)) {
      daysToExpiry = (expiryEnd - new Date(now).getTime()) / 86_400_000;
      if (daysToExpiry < limits.minDaysToExpiry) {
        reasons.push(daysToExpiry <= 0
          ? 'Contract expiry has passed.'
          : `Only ${daysToExpiry.toFixed(2)} days remain to expiry (minimum ${limits.minDaysToExpiry}).`);
      }
    }
  }

  // Evaluate delta only when the broker supplies it. The scanner never invents Greeks.
  const rawDelta = quote?.delta ?? null;
  const absDelta = rawDelta != null && Number.isFinite(Number(rawDelta)) ? Math.abs(Number(rawDelta)) : null;
  if (absDelta != null && (absDelta < limits.minAbsDelta || absDelta > limits.maxAbsDelta)) {
    reasons.push(`Option delta ${absDelta.toFixed(2)} is outside ${limits.minAbsDelta}–${limits.maxAbsDelta}.`);
  }

  return {
    ok: reasons.length === 0,
    reasons,
    moneyness,
    otm_pct: round(otmPct),
    distance_from_atm_pct: round(distancePct),
    breakeven_price: round(breakeven),
    breakeven_move_pct: round(breakevenMovePct),
    days_to_expiry: round(daysToExpiry),
    delta: round(absDelta, 4),
    delta_status: absDelta == null ? 'UNAVAILABLE' : 'AVAILABLE',
    limits: {
      max_otm_pct: limits.maxOtmPct,
      max_breakeven_move_pct: limits.maxBreakevenMovePct,
      min_days_to_expiry: limits.minDaysToExpiry,
      min_abs_delta: limits.minAbsDelta,
      max_abs_delta: limits.maxAbsDelta,
    },
  };
}

// Mandatory filter: spread, traded volume and open interest must be adequate.
export function evaluateLiquidity({ quote, limits = selectionLimits() }) {
  const reasons = [];
  let spreadPct = null;
  const volume = quote?.volume == null ? null : Number(quote.volume);
  const openInterest = quote?.openInterest == null ? null : Number(quote.openInterest);

  if (!quote) {
    reasons.push('Option quote is unavailable for the liquidity check.');
  } else {
    const bid = quote.bid == null ? null : Number(quote.bid);
    const ask = quote.ask == null ? null : Number(quote.ask);
    if (bid == null || ask == null || !Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask <= 0) {
      reasons.push('Bid/ask quote is unavailable or invalid.');
    } else if (bid > ask) {
      reasons.push('Bid is above ask (invalid quote).');
    } else {
      const mid = (bid + ask) / 2;
      spreadPct = mid > 0 ? ((ask - bid) / mid) * 100 : null;
      if (spreadPct != null && spreadPct > limits.maxSpreadPct) {
        reasons.push(`Bid-ask spread is too wide (${spreadPct.toFixed(2)}%; limit ${limits.maxSpreadPct}%).`);
      }
    }
    if (volume == null || !Number.isFinite(volume) || volume < limits.minVolume) {
      reasons.push(`Traded volume ${volume == null ? 'is unavailable' : Math.round(volume)} is below the liquidity minimum ${limits.minVolume}.`);
    }
    if (openInterest == null || !Number.isFinite(openInterest) || openInterest < limits.minOpenInterest) {
      reasons.push(`Open interest ${openInterest == null ? 'is unavailable' : Math.round(openInterest)} is below the liquidity minimum ${limits.minOpenInterest}.`);
    }
  }

  return {
    ok: reasons.length === 0,
    reasons,
    spread_pct: round(spreadPct),
    volume: Number.isFinite(volume) ? volume : null,
    open_interest: Number.isFinite(openInterest) ? openInterest : null,
    limits: {
      max_spread_pct: limits.maxSpreadPct,
      min_volume: limits.minVolume,
      min_open_interest: limits.minOpenInterest,
    },
  };
}

export function contractQualityScore({ quote, freshness, spreadPct, contract, spot, maxSpreadPct = config.optionMaxSpreadPct }) {
  let score = 50;
  if (quote?.volume != null) {
    if (quote.volume >= 10000) score += 15;
    else if (quote.volume >= 1000) score += 8;
    else if (quote.volume <= 0) score -= 30;
  } else {
    score -= 10;
  }
  if (quote?.openInterest != null) {
    if (quote.openInterest >= 100000) score += 12;
    else if (quote.openInterest >= 10000) score += 6;
    else if (quote.openInterest >= 1000) score += 3;
  } else {
    score -= 5;
  }
  if (spreadPct != null) {
    if (spreadPct <= 0.5) score += 12;
    else if (spreadPct <= 1) score += 8;
    else if (spreadPct <= maxSpreadPct) score += 3;
    else score -= 25;
  } else {
    score -= 15;
  }
  if (freshness?.status === 'FRESH') score += 8;
  else score -= 15;
  if (spot && contract.strike) {
    const distancePct = Math.abs(contract.strike - spot) / spot * 100;
    if (distancePct <= 0.25) score += 12;
    else if (distancePct <= 0.75) score += 8;
    else if (distancePct <= 1.25) score += 4;
    else if (distancePct <= config.optionMaxOtmPct) score += 0;
    else score -= 25;
  }
  return clamp(Math.round(score), 0, 100);
}

// Suitable strikes rank higher: near ATM, tighter spread, more liquidity, and
// enough time to expiry. Deep OTM contracts already fail the mandatory filter.
export function suitabilityScore({ strikeSuitability, liquidity }) {
  let score = 100;
  const distancePct = strikeSuitability?.distance_from_atm_pct ?? 100;
  if (distancePct > 0.25) score -= Math.min(30, (distancePct - 0.25) * 12);
  if (strikeSuitability?.moneyness === 'OTM') score -= 6;
  if (strikeSuitability?.moneyness === 'ITM') score -= 3;
  if (strikeSuitability?.breakeven_move_pct != null) {
    score -= Math.min(20, strikeSuitability.breakeven_move_pct * 6);
  }
  if (strikeSuitability?.delta_status === 'AVAILABLE' && strikeSuitability.delta != null) {
    score -= Math.min(15, Math.abs(strikeSuitability.delta - 0.5) * 30);
  }
  if (strikeSuitability?.days_to_expiry != null) {
    if (strikeSuitability.days_to_expiry < 1) score -= 15;
    else if (strikeSuitability.days_to_expiry < 2) score -= 8;
  }
  if (liquidity?.spread_pct != null) score -= Math.min(15, liquidity.spread_pct * 4);
  if (liquidity?.volume != null) score += liquidity.volume >= 100000 ? 5 : liquidity.volume >= 10000 ? 2 : 0;
  if (liquidity?.open_interest != null) score += liquidity.open_interest >= 100000 ? 5 : liquidity.open_interest >= 10000 ? 2 : 0;
  return clamp(Math.round(score), 0, 100);
}

function candidateDiagnostic(row, rank) {
  const affordability = row.affordability ?? {};
  const suitability = row.strike_suitability ?? {};
  const eligible = row.execution_eligibility === 'PASS';
  return {
    rank,
    instrument_token: row.instrument_token,
    symbol: row.symbol,
    option_type: row.option_type,
    expiry: row.expiry,
    strike: row.strike,
    premium: affordability.premium ?? row.ask ?? row.ltp ?? null,
    ask: row.ask ?? null,
    ltp: row.ltp ?? null,
    lot_size: affordability.lot_size ?? row.lot_size ?? null,
    one_lot_cost: affordability.one_lot_cost ?? null,
    estimated_charges: affordability.estimated_charges ?? null,
    one_lot_total_cost: affordability.one_lot_total_cost ?? null,
    maximum_affordable_premium: affordability.maximum_affordable_premium ?? null,
    available_capital: affordability.available_capital ?? null,
    affordability_status: affordability.status ?? 'FAIL',
    status: row.execution_eligibility ?? 'FAIL',
    eligible,
    age_seconds: row.option_analysis?.age_seconds ?? row.age_seconds ?? null,
    quote_ts: row.last_updated ?? null,
    moneyness: suitability.moneyness ?? 'UNKNOWN',
    otm_pct: suitability.otm_pct ?? null,
    distance_from_atm_pct: suitability.distance_from_atm_pct ?? null,
    breakeven_move_pct: suitability.breakeven_move_pct ?? null,
    days_to_expiry: suitability.days_to_expiry ?? null,
    option_technical_score: row.option_technical_score ?? null,
    contract_quality_score: row.contract_quality_score ?? null,
    suitability_score: row.suitability_score ?? null,
    combined_score: row.combined_score ?? null,
    reason: eligible
      ? 'All mandatory option checks passed.'
      : (row.blockers?.[0] ?? row.execution_reason ?? 'Not eligible.'),
  };
}

function buildExecutionAffordability(affordability, { capital, fallbackLotSize }) {
  const available = Number(capital) || 0;
  const lotSize = Number(affordability?.lot_size ?? fallbackLotSize) || null;
  const maximumAffordablePremium = affordability?.maximum_affordable_premium
    ?? (lotSize ? round(available / lotSize) : null);
  if (!affordability) {
    return {
      status: 'FAIL',
      available_capital: round(available),
      lot_size: lotSize,
      maximum_affordable_premium: maximumAffordablePremium,
      one_lot_cost: null,
      estimated_charges: null,
      one_lot_total_cost: null,
      reason: lotSize
        ? 'No eligible contract; one-lot cost needs a selected contract.'
        : 'Lot size is unavailable; one-lot affordability cannot be established.',
    };
  }
  return {
    status: affordability.status,
    available_capital: affordability.available_capital ?? round(available),
    lot_size: affordability.lot_size ?? lotSize,
    maximum_affordable_premium: maximumAffordablePremium,
    one_lot_cost: affordability.one_lot_cost ?? null,
    estimated_charges: affordability.estimated_charges ?? null,
    one_lot_total_cost: affordability.one_lot_total_cost ?? null,
    lots: affordability.lots ?? null,
    quantity: affordability.quantity ?? null,
    reason: affordability.reason ?? null,
  };
}

// Anti-spike entry check: after a wide impulse candle, do not buy near its high.
// Wait for a pullback of at least entry_spike_pullback_pct from that high.
export function evaluateEntrySpike({ candles, premium, atr = null, limits = {} }) {
  const spikeMultiple = Number(limits.entry_spike_atr_multiple ?? config.entrySpikeAtrMultiple);
  const pullbackPct = Number(limits.entry_spike_pullback_pct ?? config.entrySpikePullbackPct);
  const last = Array.isArray(candles) && candles.length ? candles[candles.length - 1] : null;
  const atrValue = atr == null ? null : Number(atr);
  const price = premium == null ? null : Number(premium);
  if (!last || price == null || !Number.isFinite(price) || price <= 0
      || atrValue == null || !Number.isFinite(atrValue) || atrValue <= 0
      || !Number.isFinite(spikeMultiple) || spikeMultiple <= 0) {
    return { ok: true, spike: false, reasons: [], atr: atrValue };
  }
  const high = Number(last.high);
  const low = Number(last.low);
  const range = high - low;
  const spike = range >= spikeMultiple * atrValue;
  const pullbackFromHighPct = high > 0 ? ((high - price) / high) * 100 : null;
  const reasons = [];
  if (spike && pullbackFromHighPct != null && pullbackFromHighPct < pullbackPct) {
    reasons.push(`Entry premium ₹${round(price)} is only ${round(pullbackFromHighPct)}% below the spike candle high ₹${round(high)} (need at least ${pullbackPct}% pullback; candle range is ${round(range / atrValue)}x ATR). Wait for a pullback.`);
  }
  return {
    ok: reasons.length === 0,
    spike,
    candle_range: round(range),
    range_atr_multiple: round(range / atrValue),
    pullback_from_high_pct: pullbackFromHighPct == null ? null : round(pullbackFromHighPct),
    reasons,
  };
}

// One-lot risk fit against the per-trade budget and the loss left in the daily
// limit. Uses the same plan builder as execution, so selection and entry agree.
export function evaluateRiskFit({ premium, lotSize, limits = null, atr = null, remainingDailyLoss = null }) {
  const entry = premium == null ? null : Number(premium);
  const lot = Number(lotSize) || 0;
  if (entry == null || !Number.isFinite(entry) || entry <= 0 || !lot || !limits) {
    return { ok: true, reason: null };
  }
  const hasBudget = limits.risk_budget != null || limits.risk_per_trade_pct != null;
  if (!hasBudget) return { ok: true, reason: null };
  const plan = buildPositionPlan({ limits, entryPremium: entry, lotSize: lot, atr, remainingDailyLoss });
  return {
    ok: Boolean(plan.ok),
    reason: plan.ok ? null : (plan.reason ?? null),
    stop_loss: plan.stop_loss ?? null,
    max_risk: plan.max_risk ?? null,
    effective_risk_budget: plan.effective_risk_budget ?? null,
  };
}

export async function scanSide({
  side,
  contracts,
  expiry,
  spot,
  capital,
  maxCapitalPerTrade = null,
  niftyAnalysis,
  now = new Date(),
  requiredCandles = config.optionCandleLookback,
  riskBlockers = [],
  riskLimits = null,
  remainingDailyLoss = null,
  // Strategy-version option filters and technical-score thresholds. When
  // omitted, environment config defaults are used (tests and legacy callers).
  optionLimits = null,
  minTechnicalScore = 55,
  neutralMinTechnicalScore = 60,
  // Strategy type. 'baseline' keeps the existing shared engine unchanged;
  // 'option_premium_momentum' adds the premium momentum conditions alongside
  // the same data, liquidity, affordability, risk-fit and anti-spike checks.
  strategyId = BASELINE_STRATEGY_ID,
  // When true, Option Premium Momentum needs a green confirmation candle after
  // the signal candle before entry.
  premiumMomentumConfirmation = false,
  // When true, Option Premium Momentum also needs the MACD line above +1 and
  // above its signal line, and the MACD histogram above 0. Older strategy
  // versions keep the old rule.
  premiumMomentumMacdAllPositive = false,
  // Optional data source for as-of replay. When omitted, live stored candles
  // and live quotes are used. The replay passes causal slices of stored data.
  dataSource = null,
}) {
  const loadCandles = dataSource?.getCandles ?? ((token) => getStoredCandles(token, config.candleInterval, 200));
  const loadQuote = dataSource?.getQuote ?? ((token, at) => getLatestQuoteWithFreshness(token, at));
  const usePremiumMomentum = strategyId === OPTION_PREMIUM_MOMENTUM_ID;
  const limits = selectionLimits(optionLimits);
  const sideContracts = contracts.filter((contract) => contract.option_type === side);
  const directionScore = niftyAnalysis?.direction_scores?.[side] ?? null;
  const niftyDirection = niftyAnalysis?.direction ?? 'neutral';
  const rows = [];
  let affordableCount = 0;
  let technicalEligibleCount = 0;

  for (const contract of sideContracts) {
    const candles = await loadCandles(contract.instrument_token);
    const { quote, freshness } = await loadQuote(contract.instrument_token, now);
    const executablePremium = quote?.ask ?? quote?.ltp ?? null;
    const affordability = evaluateAffordability({
      contract,
      quote,
      capital,
      maxCapitalPerTrade,
      charges: (entry, exit, qty) => roundTripCharges({
        entryPremium: entry / qty,
        exitPremium: exit / qty,
        quantity: qty,
      }),
    });
    if (affordability.status === 'PASS') affordableCount += 1;

    const liquidity = evaluateLiquidity({ quote, limits });
    const premiumRange = evaluatePremiumRange({ quote, limits });
    const strikeSuitability = evaluateStrikeSuitability({
      side, strike: contract.strike, spot, expiry, now, quote, limits,
    });
    const qualityScore = contractQualityScore({
      quote, freshness, spreadPct: liquidity.spread_pct, contract, spot, maxSpreadPct: limits.maxSpreadPct,
    });
    const analysis = analyzeOptionContract({
      contract,
      candles,
      quote,
      freshness,
      niftyDirection,
      niftyDirectionScore: directionScore,
      now,
      requiredCandles,
      contractQuality: qualityScore,
      affordability,
      maxSpreadPct: limits.maxSpreadPct,
    });
    const atrValue = analysis.indicators?.atr14 ?? null;
    // Additional strategy: evaluate the contract's own premium candles only.
    const premiumMomentum = usePremiumMomentum
      ? evaluateOptionPremiumMomentum({
        side, candles, now,
        requireConfirmation: Boolean(premiumMomentumConfirmation),
        macdAllPositive: Boolean(premiumMomentumMacdAllPositive),
      })
      : null;
    const entrySpike = evaluateEntrySpike({ candles, premium: executablePremium, atr: atrValue, limits: riskLimits ?? {} });
    const riskFit = riskLimits
      ? evaluateRiskFit({ premium: executablePremium, lotSize: contract.lot_size, limits: riskLimits, atr: atrValue, remainingDailyLoss })
      : { ok: true, reason: null };

    // Mandatory eligibility sequence. Score is calculated later and never
    // overrides a failed check.
    const reasons = [];
    const addReason = (message) => {
      const text = String(message ?? '').trim();
      if (text && !reasons.includes(text)) reasons.push(text);
    };

    // 1. Quote and candle freshness (live quote, completed candles, lookback).
    for (const blocker of analysis.blockers) {
      if (/candle|quote/i.test(blocker) && !/spread|volume|bid/i.test(blocker)) addReason(blocker);
    }
    if (!quote) addReason('Option quote is unavailable.');
    else if (freshness?.status && freshness.status !== 'FRESH') {
      addReason(`Option quote is ${String(freshness.status).toLowerCase()}${freshness.ageSeconds == null ? '' : ` (${Math.round(freshness.ageSeconds)}s old)`}.`);
    }
    // 2. Premium range filter.
    for (const reason of premiumRange.reasons) addReason(reason);
    // 3. Strike suitability filter.
    for (const reason of strikeSuitability.reasons) addReason(reason);
    // 4. Liquidity filter, then any remaining analysis blockers.
    for (const reason of liquidity.reasons) addReason(reason);
    // 5. Option data and technical indicators.
    for (const blocker of analysis.blockers) addReason(blocker);
    if (analysis.status !== 'READY' && reasons.length === 0) {
      addReason(`Option analysis status is ${analysis.status}.`);
    }
    if (usePremiumMomentum) {
      // 5. Option Premium Momentum strategy conditions (premium candles only).
      if (!premiumMomentum.data_ok) addReason(premiumMomentum.reason);
      else if (!premiumMomentum.signal) {
        for (const reason of premiumMomentum.reasons) addReason(reason);
      }
    } else {
      if (analysis.option_momentum_pct == null) addReason('Option premium momentum is unavailable.');
      else if (analysis.option_momentum_pct <= 0) addReason('Premium momentum is not positive.');
      const minScore = niftyDirection === 'neutral' ? Number(neutralMinTechnicalScore) : Number(minTechnicalScore);
      if (analysis.option_technical_score == null || analysis.option_technical_score < minScore) {
        addReason(`Option technical score ${analysis.option_technical_score ?? '—'} is below ${minScore}.`);
      }
      // 5b. Anti-spike entry: do not buy the top of an impulse candle.
      for (const reason of entrySpike.reasons) addReason(reason);
      // 6. NIFTY directional alignment.
      const opposite = (side === 'CE' && niftyDirection === 'bearish') || (side === 'PE' && niftyDirection === 'bullish');
      if (opposite) addReason(`Option direction conflicts with NIFTY ${niftyDirection}.`);
      if (analysis.signal_relationship && /PREMIUM DIVERGENCE|NOT ALIGNED/.test(analysis.signal_relationship)) {
        addReason(analysis.signal_relationship);
      }
    }
    if (usePremiumMomentum) {
      // Shared anti-spike entry check still applies to the new strategy.
      for (const reason of entrySpike.reasons) addReason(reason);
    }
    // Setup checks above do not depend on capital, risk budget or gate state.
    const technicalReasons = [...reasons];
    // 7. Risk validation (gate-level blockers).
    for (const reason of riskBlockers) addReason(reason);
    // 8. One-lot affordability, including charges and per-trade cap.
    if (affordability.status !== 'PASS') addReason(affordability.reason);
    if (affordability.status === 'PASS' && affordability.one_lot_total_cost == null) {
      addReason('One-lot total cost including charges cannot be established.');
    }
    const allBlockers = riskFit.ok ? [...reasons] : [...reasons, ...(riskFit.reason ? [riskFit.reason] : [])];
    const executionEligible = allBlockers.length === 0;
    if (executionEligible) technicalEligibleCount += 1;

    const suitability = suitabilityScore({ strikeSuitability, liquidity });
    const combinedScore = Math.round(
      (analysis.option_technical_score ?? 0) * 0.45
      + qualityScore * 0.35
      + suitability * 0.2,
    );

    rows.push({
      ...contract,
      instrument_token: contract.instrument_token,
      ltp: quote?.ltp ?? null,
      bid: quote?.bid ?? null,
      ask: quote?.ask ?? null,
      premium: Number.isFinite(Number(executablePremium)) ? round(executablePremium) : null,
      executable_premium: Number.isFinite(Number(executablePremium)) ? round(executablePremium) : null,
      open_interest: quote?.openInterest ?? null,
      change_in_open_interest: quote?.changeInOpenInterest ?? null,
      traded_volume: quote?.volume ?? null,
      freshness: freshness?.status ?? 'MISSING',
      age_seconds: freshness?.ageSeconds ?? null,
      last_updated: quote?.exchangeTimestamp ?? null,
      currently_holding: false,
      currently_monitoring: Boolean(quote),
      subscription_status: 'SUBSCRIBED',
      quote_collection: { status: freshness?.status ?? 'MISSING', reason: freshness?.reason ?? null, age_seconds: freshness?.ageSeconds ?? null },
      option_technical_score: analysis.option_technical_score,
      contract_quality_score: qualityScore,
      suitability_score: suitability,
      combined_score: combinedScore,
      option_momentum_pct: analysis.option_momentum_pct,
      signal_relationship: analysis.signal_relationship,
      premium_range: premiumRange,
      strike_suitability: strikeSuitability,
      liquidity,
      affordability,
      technical_ok: technicalReasons.length === 0,
      affordability_ok: affordability.status === 'PASS' && affordability.one_lot_total_cost != null,
      risk_fit: riskFit.ok,
      risk_fit_reason: riskFit.reason ?? null,
      risk_fit_detail: riskFit,
      entry_spike: entrySpike,
      ...(premiumMomentum ? { premium_momentum_strategy: premiumMomentum } : {}),
      execution_eligibility: executionEligible ? 'PASS' : 'FAIL',
      execution_reason: executionEligible ? 'All mandatory option checks passed.' : (allBlockers[0] ?? 'Not eligible.'),
      rejection_reason: executionEligible ? null : allBlockers.join(' · '),
      blockers: allBlockers,
      option_analysis: analysis.option_analysis,
      indicators: analysis.indicators,
      status: executionEligible
        ? 'TECHNICALLY_ELIGIBLE'
        : ((analysis.candle_count ?? 0) < requiredCandles ? 'INSUFFICIENT_LOOKBACK' : 'REJECTED'),
      greeks: {
        delta: analysis.indicators.delta,
        gamma: analysis.indicators.gamma,
        theta: analysis.indicators.theta,
        vega: analysis.indicators.vega,
      },
      greeks_status: analysis.option_analysis.greeks_status,
      greeks_data_quality: {},
      analysis,
    });
  }

  // Ranking only orders candidates. Eligibility is already fixed above.
  // Rank by transparent quality score first, then premium. Affordability is an
  // eligibility filter, not a ranking bonus, so a cheaper contract never wins
  // over a higher-quality one merely because it costs less.
  // Quality-first ranking. Premium is only a tie-breaker, never the primary key.
  const compareRows = (a, b) => (Number(b.combined_score) || 0) - (Number(a.combined_score) || 0)
    || (Number(b.suitability_score) || 0) - (Number(a.suitability_score) || 0)
    || (Number(b.contract_quality_score) || 0) - (Number(a.contract_quality_score) || 0)
    || (Number(b.option_technical_score) || 0) - (Number(a.option_technical_score) || 0)
    || (Number(a.strike_suitability?.distance_from_atm_pct ?? Infinity) - (Number(b.strike_suitability?.distance_from_atm_pct ?? Infinity)))
    || (Number(b.premium) || 0) - (Number(a.premium) || 0)
    || (Number(a.strike) || 0) - (Number(b.strike) || 0);
  rows.sort(compareRows);

  const eligible = rows.filter((row) => row.execution_eligibility === 'PASS');
  eligible.forEach((row, index) => { row.eligible_rank = index + 1; });
  const topCandidates = eligible.slice(0, 3);
  const affordable = rows.filter((row) => row.affordability?.status === 'PASS');
  // Show only affordable contracts in the candidate list. Contracts the user
  // cannot afford are never offered, ranked or reported.
  const diagnosticRows = affordable.slice(0, 3);
  const diagnostics = diagnosticRows.map((row, index) => candidateDiagnostic(row, row.eligible_rank ?? index + 1));
  // Only affordable contracts are candidates. Choose the largest premium among
  // setups that pass the technical checks and fit the per-trade risk budget.
  // An unaffordable strike is never offered, chosen or reported.
  const affordableTechnical = rows.filter((row) => row.technical_ok && row.affordability_ok);
  const topTechnical = affordableTechnical.find((row) => row.risk_fit) ?? null;
  const riskBlockedTechnical = affordableTechnical.find((row) => !row.risk_fit) ?? null;
  let best = null;
  let noSelectionReason = null;
  if (topTechnical) {
    if (topTechnical.execution_eligibility === 'PASS') {
      best = topTechnical;
    } else {
      noSelectionReason = `Best setup ${topTechnical.symbol} did not pass entry checks: ${topTechnical.blockers?.[0] ?? 'check failed.'}`;
    }
  } else if (riskBlockedTechnical) {
    noSelectionReason = `Best setup ${riskBlockedTechnical.symbol} exceeds the risk budget: ${riskBlockedTechnical.risk_fit_reason ?? riskBlockedTechnical.rejection_reason ?? 'one lot does not fit the risk budget.'}`;
  }
  const fallbackLotSize = sideContracts[0]?.lot_size ?? null;
  const executionAffordability = buildExecutionAffordability(best?.affordability ?? null, {
    capital,
    fallbackLotSize,
  });
  if (!best) executionAffordability.status = 'FAIL';

  const selection = best
    ? {
        status: 'SELECTED',
        symbol: best.symbol,
        instrument_token: best.instrument_token,
        expiry: best.expiry,
        strike: best.strike,
        option_type: best.option_type,
        premium: best.ask ?? best.ltp,
        executable_premium: best.executable_premium,
        ltp: best.ltp,
        bid: best.bid,
        ask: best.ask,
        lots: best.affordability?.lots ?? 1,
        quantity: best.affordability?.quantity ?? null,
        lot_size: best.lot_size,
        rank: best.eligible_rank ?? 1,
        option_technical_score: best.option_technical_score,
        contract_quality_score: best.contract_quality_score,
        suitability_score: best.suitability_score,
        combined_score: best.combined_score,
        moneyness: best.strike_suitability?.moneyness ?? 'UNKNOWN',
        otm_pct: best.strike_suitability?.otm_pct ?? null,
        distance_from_atm_pct: best.strike_suitability?.distance_from_atm_pct ?? null,
        breakeven_move_pct: best.strike_suitability?.breakeven_move_pct ?? null,
        days_to_expiry: best.strike_suitability?.days_to_expiry ?? null,
        delta: best.strike_suitability?.delta ?? null,
        delta_status: best.strike_suitability?.delta_status ?? 'UNAVAILABLE',
        premium_range: best.premium_range,
        strike_suitability: best.strike_suitability,
        liquidity: best.liquidity,
        execution_affordability: executionAffordability,
        candidate_diagnostics: diagnostics,
        candidates: topCandidates.map((row, index) => candidateDiagnostic(row, index + 1)),
        option_analysis: best.analysis.option_analysis,
        ...(best.premium_momentum_strategy ? { premium_momentum_strategy: best.premium_momentum_strategy } : {}),
        analysis_contract: best,
        reason: 'Contract passed every mandatory option check and ranked highest.',
      }
    : {
        status: 'NO_ELIGIBLE_CONTRACT',
        symbol: null,
        expiry,
        premium: null,
        execution_affordability: executionAffordability,
        candidate_diagnostics: diagnostics,
        candidates: [],
        reason: noSelectionReason ?? (affordable.length
          ? (riskBlockers.length
            ? `Risk validation failed: ${riskBlockers[0]}`
            : (affordable[0].execution_reason || 'No affordable contract cleared the mandatory checks.'))
          : (rows.length
            ? 'No contract for the current expiry fits your available capital in one lot.'
            : `No ${side} contracts are stored for the current expiry.`)),
        diagnostics: diagnostics.map((item) => ({ symbol: item.symbol, status: item.status, reason: item.reason })),
      };

  return {
    side,
    expiry,
    contracts_scanned: rows.length,
    contract_count: rows.length,
    affordable_contract_count: affordableCount,
    candidate_shortlist_count: topCandidates.length,
    technical_eligible_count: technicalEligibleCount,
    execution_eligibility: best ? 'PASS' : 'FAIL',
    category: best ? 'ELIGIBLE' : 'NO ELIGIBLE CONTRACT',
    nifty_direction_score: directionScore,
    option_technical_score: best?.option_technical_score ?? (rows[0]?.option_technical_score ?? null),
    contract_quality_score: best?.contract_quality_score ?? (rows[0]?.contract_quality_score ?? null),
    suitability_score: best?.suitability_score ?? (rows[0]?.suitability_score ?? null),
    combined_score: best?.combined_score ?? null,
    votes_for: 0,
    rules_evaluated: niftyAnalysis?.families?.length ?? 0,
    supporting_signals: best?.analysis?.supporting_signals ?? [],
    conflicting_signals: best?.analysis?.conflicting_signals ?? [],
    missing_data: affordable[0]?.blockers ?? [],
    selection,
    top_candidates: topCandidates,
    candidate_diagnostics: diagnostics,
    contracts: rows,
    calculated_at: new Date(now).toISOString(),
  };
}

// Build the final-decision rejection list. When NIFTY has a direction, the
// matching option side is listed first (PE for bearish, CE for bullish). The
// opposite side cannot be traded in that direction, so its momentum rejection
// is omitted to keep the list clear.
export function buildRejectionReasonList({ direction, sideReasons = [], otherReasons = [] }) {
  const normalized = String(direction ?? 'neutral').toLowerCase();
  const primarySide = normalized === 'bearish' ? 'PE' : normalized === 'bullish' ? 'CE' : null;
  const oppositeSide = primarySide === 'PE' ? 'CE' : primarySide === 'CE' ? 'PE' : null;
  const ordered = primarySide
    ? [...sideReasons].sort((a, b) => Number(!String(a).startsWith(`${primarySide}:`)) - Number(!String(b).startsWith(`${primarySide}:`)))
    : [...sideReasons];
  const isOppositeMomentum = (reason) => {
    if (!oppositeSide) return false;
    const text = String(reason ?? '');
    return /momentum/i.test(text)
      && (text.startsWith(`${oppositeSide}:`) || text.startsWith(`${oppositeSide} blocked:`));
  };
  return [...new Set([...ordered, ...otherReasons].filter(Boolean))]
    .filter((reason) => !isOppositeMomentum(reason));
}

export function selectFinalSide(ceScan, peScan) {
  const ce = ceScan?.selection;
  const pe = peScan?.selection;
  const ceOk = ce?.status === 'SELECTED';
  const peOk = pe?.status === 'SELECTED';
  if (ceOk && peOk) {
    const ceScore = Number(ce.combined_score) || 0;
    const peScore = Number(pe.combined_score) || 0;
    if (peScore !== ceScore) return peScore > ceScore ? 'PE' : 'CE';
    const ceSuit = Number(ce.suitability_score) || 0;
    const peSuit = Number(pe.suitability_score) || 0;
    if (peSuit !== ceSuit) return peSuit > ceSuit ? 'PE' : 'CE';
    return 'CE';
  }
  if (ceOk) return 'CE';
  if (peOk) return 'PE';
  return null;
}
