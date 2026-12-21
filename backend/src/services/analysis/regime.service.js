import { config } from '../../config.js';
import { computeIndicatorSet } from '../../lib/indicators.js';

// Independent indicator families. Each returns { family, direction, status, reasons, confidence }.
export function evaluateDirectionFamilies(indicators, candles) {
  const { last_close: price } = indicators;
  const families = [];

  if (indicators.supertrend_10_3 != null && indicators.supertrend_direction != null) {
    const up = indicators.supertrend_direction === 1;
    families.push({
      family: 'Supertrend(10,3)',
      direction: up ? 'bullish' : 'bearish',
      status: 'CALCULATED',
      reasons: [`Supertrend is ${up ? 'below price (up trend)' : 'above price (down trend)'} at ${round(indicators.supertrend_10_3)}.`],
      confidence: 1,
    });
  } else {
    families.push({ family: 'Supertrend(10,3)', direction: 'neutral', status: 'MISSING', reasons: ['Supertrend is unavailable.'], confidence: 0 });
  }

  if (indicators.ema7 != null && indicators.ema21 != null) {
    const up = indicators.ema7 > indicators.ema21;
    families.push({
      family: 'EMA 7/21',
      direction: up ? 'bullish' : 'bearish',
      status: 'CALCULATED',
      reasons: [`EMA7 ${round(indicators.ema7)} ${up ? 'above' : 'below'} EMA21 ${round(indicators.ema21)}.`],
      confidence: 1,
    });
  } else {
    families.push({ family: 'EMA 7/21', direction: 'neutral', status: 'MISSING', reasons: ['EMA values are unavailable.'], confidence: 0 });
  }

  if (indicators.macd_histogram != null) {
    const up = indicators.macd_histogram > 0;
    families.push({
      family: 'MACD',
      direction: up ? 'bullish' : 'bearish',
      status: 'CALCULATED',
      reasons: [`MACD histogram ${round(indicators.macd_histogram)} is ${up ? 'positive' : 'negative'}.`],
      confidence: 1,
    });
  } else {
    families.push({ family: 'MACD', direction: 'neutral', status: 'MISSING', reasons: ['MACD is unavailable.'], confidence: 0 });
  }

  if (indicators.rsi14 != null) {
    let direction = 'neutral';
    if (indicators.rsi14 >= 55) direction = 'bullish';
    else if (indicators.rsi14 <= 45) direction = 'bearish';
    families.push({
      family: 'RSI 14',
      direction,
      status: 'CALCULATED',
      reasons: [`RSI14 is ${round(indicators.rsi14)} (${direction}).`],
      confidence: direction === 'neutral' ? 0 : 1,
    });
  } else {
    families.push({ family: 'RSI 14', direction: 'neutral', status: 'MISSING', reasons: ['RSI is unavailable.'], confidence: 0 });
  }

  if (indicators.vwap != null && price != null) {
    const up = price > indicators.vwap;
    families.push({
      family: 'VWAP',
      direction: up ? 'bullish' : 'bearish',
      status: 'CALCULATED',
      reasons: [`Price ${round(price)} is ${up ? 'above' : 'below'} VWAP ${round(indicators.vwap)}.`],
      confidence: 1,
    });
  } else {
    families.push({ family: 'VWAP', direction: 'neutral', status: 'MISSING', reasons: ['VWAP is unavailable.'], confidence: 0 });
  }

  if (indicators.market_structure && indicators.market_structure !== 'UNKNOWN') {
    let direction = 'neutral';
    if (indicators.market_structure === 'HIGHER_HIGHS') direction = 'bullish';
    if (indicators.market_structure === 'LOWER_LOWS') direction = 'bearish';
    families.push({
      family: 'Market structure',
      direction,
      status: 'CALCULATED',
      reasons: [`Structure is ${indicators.market_structure.replaceAll('_', ' ').toLowerCase()}.`],
      confidence: direction === 'neutral' ? 0 : 1,
    });
  } else {
    families.push({ family: 'Market structure', direction: 'neutral', status: 'MISSING', reasons: ['Not enough candles for structure.'], confidence: 0 });
  }

  if (indicators.adx14 != null && indicators.di_plus14 != null && indicators.di_minus14 != null) {
    const trending = indicators.adx14 >= 20;
    const direction = !trending ? 'neutral' : indicators.di_plus14 > indicators.di_minus14 ? 'bullish' : 'bearish';
    families.push({
      family: 'ADX/DI',
      direction,
      status: 'CALCULATED',
      reasons: [`ADX ${round(indicators.adx14)} with DI+ ${round(indicators.di_plus14)} / DI- ${round(indicators.di_minus14)} (${trending ? 'trending' : 'weak trend'}).`],
      confidence: trending ? 1 : 0,
    });
  } else {
    families.push({ family: 'ADX/DI', direction: 'neutral', status: 'MISSING', reasons: ['ADX/DI is unavailable.'], confidence: 0 });
  }

  return families;
}

function round(value) {
  return value == null ? null : Number(Number(value).toFixed(3));
}

export function classifyVolatility(indicators) {
  if (indicators.atr14 == null || !indicators.last_close) return { status: 'UNKNOWN', atrPct: null };
  const atrPct = (indicators.atr14 / indicators.last_close) * 100;
  if (atrPct >= 1.5) return { status: 'HIGH', atrPct: round(atrPct) };
  if (atrPct <= 0.5) return { status: 'LOW', atrPct: round(atrPct) };
  return { status: 'NORMAL', atrPct: round(atrPct) };
}

export function analyzeUnderlying(candles, { requiredLookback = config.niftyCandleLookback, now = new Date() } = {}) {
  const candleCount = candles.length;
  const lastCandleAt = candleCount ? candles[candleCount - 1].ts : null;
  if (candleCount < 1) {
    return {
      status: 'INSUFFICIENT_DATA',
      direction: 'neutral',
      output: 'INSUFFICIENT_DATA',
      regime: 'UNCLEAR',
      volatility: 'UNKNOWN',
      candle_count: 0,
      required_candle_count: requiredLookback,
      last_candle_at: null,
      candle_age_seconds: null,
      indicators: {},
      families: [],
      direction_scores: { CE: null, PE: null },
      confidence: 0,
      reasons: [`NIFTY candles are missing; ${requiredLookback} completed 5-minute candles are required.`],
      quality_status: 'MISSING',
    };
  }
  const indicators = computeIndicatorSet(candles);
  const families = evaluateDirectionFamilies(indicators, candles);
  const evaluated = families.filter((family) => family.status === 'CALCULATED');
  const bullish = evaluated.filter((family) => family.direction === 'bullish').length;
  const bearish = evaluated.filter((family) => family.direction === 'bearish').length;
  const neutral = evaluated.length - bullish - bearish;
  const volatility = classifyVolatility(indicators);
  const enoughHistory = candleCount >= requiredLookback;
  const ageSeconds = Math.max(0, (now.getTime() - new Date(lastCandleAt).getTime()) / 1000);
  const reasons = [];
  let direction = 'neutral';
  let output = 'NEUTRAL';
  let regime = 'UNCLEAR';
  let confidence = 0;

  if (!enoughHistory) {
    output = 'INSUFFICIENT_DATA';
    reasons.push(`Only ${candleCount} of ${requiredLookback} required NIFTY candles are stored.`);
  } else if (evaluated.length < 4) {
    output = 'INSUFFICIENT_DATA';
    reasons.push('Too few indicator families are available.');
  } else {
    const net = bullish - bearish;
    if (volatility.status === 'HIGH' && Math.abs(net) < 3) {
      regime = 'HIGH_VOLATILITY';
    } else if (bullish >= 3 && bearish >= 3) {
      output = 'CONFLICTING_DATA';
      direction = 'neutral';
      regime = 'UNCLEAR';
      reasons.push(`Indicator families conflict (${bullish} bullish vs ${bearish} bearish).`);
    } else if (bullish >= 4 && net >= 2) {
      direction = 'bullish';
      output = bullish >= 6 && net >= 4 ? 'STRONG_BULLISH' : 'BULLISH';
      regime = indicators.adx14 != null && indicators.adx14 >= 20 ? 'TRENDING_UP' : 'RANGE_UP';
    } else if (bearish >= 4 && net <= -2) {
      direction = 'bearish';
      output = bearish >= 6 && net <= -4 ? 'STRONG_BEARISH' : 'BEARISH';
      regime = indicators.adx14 != null && indicators.adx14 >= 20 ? 'TRENDING_DOWN' : 'RANGE_DOWN';
    } else if (Math.abs(net) <= 1) {
      direction = 'neutral';
      output = 'NEUTRAL';
      regime = volatility.status === 'HIGH' ? 'HIGH_VOLATILITY' : 'RANGE';
      reasons.push(`Indicator families are mixed (${bullish} bullish, ${bearish} bearish, ${neutral} neutral).`);
    } else if (net > 0) {
      direction = 'bullish';
      output = 'BULLISH';
      regime = 'RANGE_UP';
    } else {
      direction = 'bearish';
      output = 'BEARISH';
      regime = 'RANGE_DOWN';
    }
    confidence = Math.round(((Math.abs(net) / Math.max(1, evaluated.length)) * 100));
    for (const family of families) {
      if (family.status === 'CALCULATED') reasons.push(`${family.family}: ${family.reasons[0]}`);
    }
    if (!enoughHistory) reasons.unshift(`Only ${candleCount} of ${requiredLookback} required NIFTY candles are stored.`);
  }

  const ceScore = Math.max(0, Math.min(100, Math.round(((bullish + 0.5 * neutral) / Math.max(1, evaluated.length || 1)) * 100)));
  const peScore = Math.max(0, Math.min(100, Math.round(((bearish + 0.5 * neutral) / Math.max(1, evaluated.length || 1)) * 100)));

  return {
    status: enoughHistory ? 'READY' : 'INSUFFICIENT_DATA',
    direction,
    output,
    regime,
    volatility: volatility.status,
    atr_pct: volatility.atrPct,
    candle_count: candleCount,
    required_candle_count: requiredLookback,
    last_candle_at: lastCandleAt,
    candle_age_seconds: Math.round(ageSeconds),
    indicators,
    families,
    direction_scores: { CE: ceScore, PE: peScore },
    confidence,
    reasons,
    quality_status: enoughHistory ? 'CALCULATED' : 'INSUFFICIENT_DATA',
  };
}
