// Deterministic signal engine. Separates market direction, CE condition, PE condition,
// market regime, entry eligibility and final decision. Every NO_TRADE has a measurable reason.
import {
  evaluateOptionPremiumMomentum,
  STRATEGY_ID as OPTION_PREMIUM_MOMENTUM_ID,
  STRATEGY_NAME as OPTION_PREMIUM_MOMENTUM_NAME,
} from '../strategy/optionPremiumMomentum.service.js';
import { BASELINE_STRATEGY_ID, strategyInfo } from '../strategy/strategyRegistry.service.js';

// Additional strategy condition adapter. CE and PE use the same bullish premium
// rules; the side only labels the output. No NIFTY direction filter is applied.
export function conditionFromPremiumMomentum(evaluation, side) {
  const sideExpectation = side === 'CE' ? 'bullish' : 'bearish';
  if (!evaluation) {
    return {
      label: 'INSUFFICIENT_DATA',
      eligible: false,
      score: null,
      side_expectation: sideExpectation,
      strategy_id: OPTION_PREMIUM_MOMENTUM_ID,
      reasons: [`${side} option premium momentum data is unavailable.`],
    };
  }
  if (!evaluation.data_ok) {
    return {
      label: 'DATA_BLOCKED',
      eligible: false,
      score: null,
      side_expectation: sideExpectation,
      strategy_id: evaluation.strategy_id,
      data_status: evaluation.data_status,
      reasons: [evaluation.reason],
    };
  }
  if (!evaluation.signal) {
    return {
      label: 'WEAK',
      eligible: false,
      score: null,
      side_expectation: sideExpectation,
      strategy_id: evaluation.strategy_id,
      conditions: evaluation.conditions,
      failed_conditions: evaluation.failed_conditions,
      indicators: evaluation.indicators,
      reasons: evaluation.reasons?.length ? evaluation.reasons : [evaluation.reason],
    };
  }
  return {
    label: 'FAVOURABLE',
    eligible: true,
    score: null,
    side_expectation: sideExpectation,
    strategy_id: evaluation.strategy_id,
    conditions: evaluation.conditions,
    failed_conditions: [],
    indicators: evaluation.indicators,
    reasons: [evaluation.reason],
  };
}

export function evaluatePremiumMomentumSides({
  ceCandles = [], peCandles = [], now = new Date(),
  requireConfirmation = false, macdAllPositive = false,
} = {}) {
  return {
    CE: evaluateOptionPremiumMomentum({ side: 'CE', candles: ceCandles, now, requireConfirmation, macdAllPositive }),
    PE: evaluateOptionPremiumMomentum({ side: 'PE', candles: peCandles, now, requireConfirmation, macdAllPositive }),
  };
}

export function conditionFromOption(analysis, side, niftyDirection, { minTechnicalScore = 55, neutralMinTechnicalScore = 60 } = {}) {
  if (!analysis) return { label: 'INSUFFICIENT_DATA', reasons: [`${side} contract data is unavailable.`] };
  const score = analysis.option_technical_score;
  const reasons = [];
  if (analysis.status !== 'READY') {
    reasons.push(...analysis.blockers);
    return { label: analysis.status === 'INSUFFICIENT_DATA' ? 'INSUFFICIENT_DATA' : 'DATA_BLOCKED', reasons };
  }
  const sideExpectation = side === 'CE' ? 'bullish' : 'bearish';
  const opposite = (side === 'CE' && niftyDirection === 'bearish') || (side === 'PE' && niftyDirection === 'bullish');
  if (opposite) {
    reasons.push(`${side} conflicts with NIFTY direction (${niftyDirection}).`);
  }
  if (analysis.option_momentum_pct != null && analysis.option_momentum_pct <= 0) {
    reasons.push(`${side} premium momentum is not positive (${analysis.option_momentum_pct.toFixed(2)}%).`);
  }
  if (analysis.signal_relationship && /PREMIUM DIVERGENCE|NOT ALIGNED/.test(analysis.signal_relationship)) {
    reasons.push(analysis.signal_relationship);
  }
  const minScore = niftyDirection === 'neutral' ? Number(neutralMinTechnicalScore) : Number(minTechnicalScore);
  if (score == null || score < minScore) {
    reasons.push(`${side} option technical score ${score ?? '—'} is below the ${minScore} confirmation threshold.`);
  }
  if (analysis.affordability?.status !== 'PASS') {
    reasons.push(`${side} contract is not affordable: ${analysis.affordability?.reason ?? 'affordability unavailable'}`);
  }
  if (analysis.spread_pct == null) reasons.push(`${side} bid-ask spread is unavailable.`);
  const eligible = reasons.length === 0;
  let label = 'WEAK';
  if (eligible && score >= 75) label = 'STRONG';
  else if (eligible) label = 'FAVOURABLE';
  else if (score >= 55 && analysis.status === 'READY') label = 'NEUTRAL';
  else if (analysis.status === 'INSUFFICIENT_DATA') label = 'INSUFFICIENT_DATA';
  return { label, eligible, score, side_expectation: sideExpectation, reasons };
}

export function generateSignal({
  niftyAnalysis, ceAnalysis, peAnalysis, expiry, now = new Date(),
  minTechnicalScore = 55, neutralMinTechnicalScore = 60,
  strategyId = BASELINE_STRATEGY_ID,
  ceStrategySignal = null, peStrategySignal = null,
}) {
  const niftyDirection = niftyAnalysis?.direction ?? 'neutral';
  const scoreThresholds = { minTechnicalScore, neutralMinTechnicalScore };
  const usePremiumMomentum = strategyId === OPTION_PREMIUM_MOMENTUM_ID;
  const strategyName = strategyInfo(strategyId).name;
  const ceCondition = usePremiumMomentum
    ? conditionFromPremiumMomentum(ceStrategySignal, 'CE')
    : conditionFromOption(ceAnalysis, 'CE', niftyDirection, scoreThresholds);
  const peCondition = usePremiumMomentum
    ? conditionFromPremiumMomentum(peStrategySignal, 'PE')
    : conditionFromOption(peAnalysis, 'PE', niftyDirection, scoreThresholds);
  const reasons = [];

  if (!usePremiumMomentum) {
    if (!niftyAnalysis || niftyAnalysis.status === 'INSUFFICIENT_DATA') {
      reasons.push(...(niftyAnalysis?.reasons ?? ['NIFTY analysis is unavailable.']));
    }
    if (niftyAnalysis?.output === 'CONFLICTING_DATA') {
      reasons.push('Market indicator families conflict; wait for a clearer read.');
    }
  }

  const ceEligible = ceCondition.eligible === true;
  const peEligible = peCondition.eligible === true;
  const tieCondition = ceEligible && peEligible;
  let chosenSide = null;
  if (ceEligible && peEligible) {
    const ceScore = ceAnalysis?.option_technical_score ?? 0;
    const peScore = peAnalysis?.option_technical_score ?? 0;
    chosenSide = ceScore >= peScore ? 'CE' : 'PE';
  } else if (ceEligible) chosenSide = 'CE';
  else if (peEligible) chosenSide = 'PE';

  let finalDecision = 'NO_TRADE';
  let entryEligibility = 'BLOCKED';
  let confidence = null;
  if (chosenSide) {
    finalDecision = chosenSide === 'CE' ? 'BUY_CE' : 'BUY_PE';
    entryEligibility = 'ELIGIBLE';
    const analysis = chosenSide === 'CE' ? ceAnalysis : peAnalysis;
    if (usePremiumMomentum) {
      const chosenEvaluation = chosenSide === 'CE' ? ceStrategySignal : peStrategySignal;
      confidence = chosenEvaluation?.indicators?.last_close != null
        ? null
        : (analysis?.option_technical_score ?? null);
      reasons.push(chosenEvaluation?.confirmation?.required
        ? `${chosenSide} option premium passed all ${OPTION_PREMIUM_MOMENTUM_NAME} conditions (MACD line above +1 and above its signal line, histogram above 0) on its own premium candles, and the next candle confirmed the entry.`
        : `${chosenSide} option premium passed all ${OPTION_PREMIUM_MOMENTUM_NAME} conditions (MACD line above +1 and above its signal line, histogram above 0) on its own premium candles.`);
    } else {
      confidence = analysis?.option_technical_score ?? null;
      reasons.push(`${chosenSide} option contract passed candle, freshness, liquidity, affordability and technical checks.`);
    }
    if (tieCondition) {
      reasons.push(usePremiumMomentum
        ? `Both sides passed ${OPTION_PREMIUM_MOMENTUM_NAME}; ${chosenSide} has the higher option technical score.`
        : `Both sides passed; ${chosenSide} has the higher option technical score.`);
    }
  } else {
    if (ceCondition.reasons?.length) reasons.push(`CE blocked: ${ceCondition.reasons[0]}`);
    if (peCondition.reasons?.length) reasons.push(`PE blocked: ${peCondition.reasons[0]}`);
    if (!reasons.length) reasons.push('No option contract passed the entry confirmation rules.');
  }

  return {
    ts: new Date(now).toISOString(),
    expiry: expiry ?? null,
    market_direction: niftyAnalysis?.output ?? 'INSUFFICIENT_DATA',
    nifty_direction: niftyDirection,
    ce_condition: ceCondition.label,
    pe_condition: peCondition.label,
    ce_detail: ceCondition,
    pe_detail: peCondition,
    regime: niftyAnalysis?.regime ?? 'UNCLEAR',
    volatility: niftyAnalysis?.volatility ?? 'UNKNOWN',
    entry_eligibility: entryEligibility,
    final_decision: finalDecision,
    selected_side: chosenSide,
    confidence,
    confidence_kind: 'OPTION TECHNICAL SCORE · NOT A WIN PROBABILITY',
    strategy_id: strategyId,
    strategy_name: strategyName,
    strategy_conditions: {
      CE: ceCondition,
      PE: peCondition,
    },
    reasons,
  };
}
