// Weighted trade-quality scoring engine. Configurable weights, deterministic,
// explainable. The score is advisory for entry quality only: it never overrides
// the risk engine, which has final authority.

import { one, query } from '../../db.js';
import { audit } from '../audit.service.js';

export const DEFAULT_WEIGHTS = Object.freeze({
  underlying_confirmation: 20,
  premium_strength: 20,
  momentum: 15,
  trend_strength: 15,
  volume_confirmation: 10,
  volatility_conditions: 10,
  price_action: 10,
});

export const WEIGHT_BOUNDS = Object.freeze({ min: 0, max: 40 });

function clamp(value, min = 0, max = 100) {
  return Math.max(min, Math.min(max, value));
}

function round(value, digits = 2) {
  if (value == null || !Number.isFinite(Number(value))) return null;
  return Number(Number(value).toFixed(digits));
}

export async function getQualityWeights() {
  const row = await one(`SELECT value FROM app_settings WHERE key = 'quality_score_weights'`);
  const raw = row?.value && typeof row.value === 'object' ? row.value : {};
  const out = {};
  for (const key of Object.keys(DEFAULT_WEIGHTS)) {
    const value = Number(raw[key]);
    out[key] = Number.isFinite(value) && value >= WEIGHT_BOUNDS.min && value <= WEIGHT_BOUNDS.max
      ? value
      : DEFAULT_WEIGHTS[key];
  }
  return out;
}

export async function setQualityWeights(body, actor = 'operator') {
  const current = await getQualityWeights();
  const next = { ...current };
  for (const key of Object.keys(DEFAULT_WEIGHTS)) {
    if (body?.[key] === undefined) continue;
    const value = Number(body[key]);
    if (!Number.isFinite(value) || value < WEIGHT_BOUNDS.min || value > WEIGHT_BOUNDS.max) {
      const error = new Error(`${key} weight must be between ${WEIGHT_BOUNDS.min} and ${WEIGHT_BOUNDS.max}.`);
      error.status = 422;
      throw error;
    }
    next[key] = value;
  }
  if (Object.values(next).every((value) => value === 0)) {
    const error = new Error('At least one quality weight must be above zero.');
    error.status = 422;
    throw error;
  }
  await query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('quality_score_weights', $1::jsonb, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [JSON.stringify(next)],
  );
  await query(
    `INSERT INTO config_versions (actor, kind, version, config, reason) VALUES ($1,'quality_weights','v1',$2::jsonb,'operator update')`,
    [actor ?? 'operator', JSON.stringify(next)],
  );
  await audit(actor, 'update_quality_weights', 'app_settings', 'quality_score_weights', next);
  return next;
}

// Build the weighted score from the analysis engines.
export function computeTradeQualityScore({
  side = 'CE',
  niftyAnalysis = null,
  optionAnalysis = null,
  premiumEngine = null,
  marketCondition = null,
  weights = DEFAULT_WEIGHTS,
} = {}) {
  const niftyDirection = niftyAnalysis?.direction ?? 'neutral';
  const expected = side === 'CE' ? 'bullish' : 'bearish';
  const indicators = optionAnalysis?.indicators ?? premiumEngine?.indicators ?? {};
  const momentum = optionAnalysis?.option_momentum_pct ?? premiumEngine?.momentum_pct ?? null;
  const technicalScore = optionAnalysis?.option_technical_score ?? null;
  const premiumScore = premiumEngine?.premium_strength_score ?? null;
  const adx = niftyAnalysis?.indicators?.adx14 ?? null;
  const volumeRatio = indicators.volume_ratio20 ?? premiumEngine?.volume_ratio20 ?? null;
  const volatility = niftyAnalysis?.volatility ?? 'UNKNOWN';
  const marketCond = marketCondition?.condition ?? 'UNCLEAR';
  const price = indicators.last_close ?? null;
  const ema21 = indicators.ema21 ?? null;
  const vwap = indicators.vwap ?? null;

  const components = [];
  const add = (key, label, score, reasons) => {
    const weight = Number(weights?.[key] ?? DEFAULT_WEIGHTS[key]);
    components.push({ key, label, weight, score: Math.round(clamp(score)), weighted: round((clamp(score) * weight) / 100), reasons });
  };

  // 1. Underlying directional confirmation.
  let underlying = 50;
  const uReasons = [];
  if (niftyDirection === expected) { underlying = 85; uReasons.push(`NIFTY direction ${niftyDirection} agrees with ${side}.`); }
  else if (niftyDirection === 'neutral') { underlying = 45; uReasons.push('NIFTY direction is neutral.'); }
  else { underlying = 10; uReasons.push(`NIFTY direction ${niftyDirection} conflicts with ${side}.`); }
  if (optionAnalysis?.signal_relationship?.includes('CONFIRMATION')) { underlying += 10; uReasons.push(optionAnalysis.signal_relationship); }
  if (marketCondition?.sudden_reversal) { underlying -= 20; uReasons.push('Sudden reversal detected.'); }
  add('underlying_confirmation', 'Underlying directional confirmation', underlying, uReasons);

  // 2. Option premium strength.
  const strength = premiumScore != null ? premiumScore : (premiumEngine ? premiumEngine.premium_strength_score : technicalScore);
  add('premium_strength', 'Option premium strength', strength ?? 30, [
    premiumEngine?.premium_direction ? `Premium direction ${premiumEngine.premium_direction}.` : 'Premium direction unavailable.',
    premiumEngine?.spread_pct != null ? `Spread ${premiumEngine.spread_pct}%.` : 'Spread unavailable.',
  ]);

  // 3. Momentum.
  let momentumScore = 30;
  const mReasons = [];
  if (momentum == null) mReasons.push('Momentum unavailable.');
  else {
    momentumScore = clamp(50 + momentum * 5);
    mReasons.push(`Premium momentum ${round(momentum)}%.`);
    if (optionAnalysis?.option_technical_score != null) mReasons.push(`Technical score ${optionAnalysis.option_technical_score}.`);
  }
  add('momentum', 'Momentum', momentumScore, mReasons);

  // 4. Trend strength.
  let trendScore = 30;
  const tReasons = [];
  if (adx == null) tReasons.push('ADX unavailable.');
  else {
    trendScore = clamp((adx / 40) * 100);
    tReasons.push(`ADX ${round(adx)}.`);
    const aligned = side === 'CE' ? niftyAnalysis?.indicators?.di_plus14 > niftyAnalysis?.indicators?.di_minus14
      : niftyAnalysis?.indicators?.di_minus14 > niftyAnalysis?.indicators?.di_plus14;
    if (aligned) { trendScore += 10; tReasons.push('DI direction agrees.'); }
    if (niftyAnalysis?.indicators?.supertrend_direction === (side === 'CE' ? 1 : -1)) { trendScore += 10; tReasons.push('Supertrend agrees.'); }
  }
  add('trend_strength', 'Trend strength', trendScore, tReasons);

  // 5. Volume confirmation.
  let volumeScore = 25;
  const vReasons = [];
  if (volumeRatio == null) vReasons.push('Volume ratio unavailable.');
  else {
    volumeScore = clamp(30 + volumeRatio * 35);
    vReasons.push(`Volume ratio ${round(volumeRatio)}x 20-bar average.`);
    if (Number(premiumEngine?.open_interest) > 0) vReasons.push('Open interest available.');
  }
  add('volume_confirmation', 'Volume confirmation', volumeScore, vReasons);

  // 6. Volatility conditions.
  let volScore = 50;
  const volReasons = [`NIFTY volatility ${volatility}.`, `Market condition ${marketCond}.`];
  if (marketCond === 'HIGH_VOLATILITY') volScore = 25;
  else if (marketCond === 'LOW_VOLATILITY') volScore = 40;
  else if (marketCond === 'PREMIUM_DECAY') volScore = 15;
  else if (marketCond === 'SUDDEN_REVERSAL') volScore = 20;
  else if (marketCond === 'TREND_CONTINUATION') volScore = 80;
  else if (marketCond === 'SIDEWAYS') volScore = 35;
  add('volatility_conditions', 'Volatility conditions', volScore, volReasons);

  // 7. Price action.
  let actionScore = 30;
  const aReasons = [];
  if (price == null) aReasons.push('Premium price unavailable.');
  else {
    actionScore = 40;
    if (ema21 != null) { if (price > ema21) { actionScore += 20; aReasons.push('Premium above EMA21.'); } else aReasons.push('Premium below EMA21.'); }
    if (vwap != null) { if (price > vwap) { actionScore += 20; aReasons.push('Premium above VWAP.'); } else aReasons.push('Premium below VWAP.'); }
    const structure = indicators.market_structure;
    if (structure === 'HIGHER_HIGHS') { actionScore += 15; aReasons.push('Premium structure higher highs.'); }
    if (structure === 'LOWER_LOWS') { actionScore -= 15; aReasons.push('Premium structure lower lows.'); }
  }
  add('price_action', 'Price action', actionScore, aReasons);

  const totalWeight = components.reduce((sum, c) => sum + c.weight, 0) || 1;
  const weightedSum = components.reduce((sum, c) => sum + ((c.score * c.weight) / 100), 0);
  const total = Math.round(clamp((weightedSum / totalWeight) * 100));
  return {
    side,
    total,
    threshold: 55,
    weights,
    components,
    top_reasons: components
      .filter((c) => c.weight > 0)
      .sort((a, b) => b.weighted - a.weighted)
      .slice(0, 3)
      .map((c) => `${c.label}: ${c.score}/100 (weight ${c.weight}%)`),
    note: 'Quality score is advisory. The risk engine always has final authority.',
  };
}
