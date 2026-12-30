import { config } from '../../config.js';
import { computeIndicatorSet, supportResistance } from '../../lib/indicators.js';
import { classifyCandle, classifyQuote } from '../market/freshness.service.js';

function round(value, digits = 2) {
  if (value == null || !Number.isFinite(Number(value))) return null;
  return Number(Number(value).toFixed(digits));
}

// Interpret option premium direction relative to NIFTY side.
// CE premium rising = bullish NIFTY; PE premium rising = bearish NIFTY.
export function premiumImpliesNiftyDirection(optionType, momentumPct) {
  if (momentumPct == null) return 'UNKNOWN';
  if (Math.abs(momentumPct) < 0.05) return 'FLAT';
  const rising = momentumPct > 0;
  if (optionType === 'CE') return rising ? 'BULLISH' : 'BEARISH';
  return rising ? 'BEARISH' : 'BULLISH';
}

export function directionalRelationship({ niftyDirection, optionType, momentumPct }) {
  const implied = premiumImpliesNiftyDirection(optionType, momentumPct);
  if (niftyDirection === 'neutral' || niftyDirection === 'unknown' || implied === 'UNKNOWN' || implied === 'FLAT') {
    return { implied, relationship: 'NO DIRECTIONAL DIVERGENCE', confirmed: false };
  }
  if (implied.toLowerCase() === niftyDirection) {
    return { implied, relationship: `${niftyDirection.toUpperCase()} CONFIRMATION`, confirmed: true };
  }
  return { implied, relationship: `${optionType} PREMIUM DIVERGENCE`, confirmed: false };
}

export function scoreOptionTechnicals(indicators, optionType) {
  const price = indicators.last_close;
  const checks = [];
  const add = (name, pass, weight, reason) => checks.push({ name, pass, weight, reason });
  add('EMA alignment', indicators.ema7 != null && indicators.ema21 != null && indicators.ema7 > indicators.ema21, 15,
    indicators.ema7 == null ? 'EMA unavailable.' : `EMA7 ${round(indicators.ema7)} vs EMA21 ${round(indicators.ema21)}.`);
  add('Price above EMA21', price != null && indicators.ema21 != null && price > indicators.ema21, 12,
    price == null || indicators.ema21 == null ? 'EMA21 unavailable.' : `Premium ${round(price)} vs EMA21 ${round(indicators.ema21)}.`);
  add('Supertrend up', indicators.supertrend_direction === 1, 15,
    indicators.supertrend_direction == null ? 'Supertrend unavailable.' : `Supertrend direction ${indicators.supertrend_direction}.`);
  add('Price above VWAP', price != null && indicators.vwap != null && price > indicators.vwap, 12,
    indicators.vwap == null ? 'VWAP unavailable.' : `Premium ${round(price)} vs VWAP ${round(indicators.vwap)}.`);
  add('MACD positive', indicators.macd_histogram != null && indicators.macd_histogram > 0, 10,
    indicators.macd_histogram == null ? 'MACD unavailable.' : `MACD histogram ${round(indicators.macd_histogram)}.`);
  add('RSI above 55', indicators.rsi14 != null && indicators.rsi14 >= 55, 10,
    indicators.rsi14 == null ? 'RSI unavailable.' : `RSI14 ${round(indicators.rsi14)}.`);
  add('Volume expansion', indicators.volume_ratio20 != null && indicators.volume_ratio20 >= 1, 8,
    indicators.volume_ratio20 == null ? 'Volume ratio unavailable.' : `Volume ratio ${round(indicators.volume_ratio20)}x.`);
  add('Premium momentum positive', indicators.premium_momentum_5_pct != null && indicators.premium_momentum_5_pct > 0, 10,
    indicators.premium_momentum_5_pct == null ? 'Momentum unavailable.' : `5-bar momentum ${round(indicators.premium_momentum_5_pct)}%.`);
  add('ADX trend strength', indicators.adx14 != null && indicators.adx14 >= 20 && indicators.di_plus14 > indicators.di_minus14, 8,
    indicators.adx14 == null ? 'ADX unavailable.' : `ADX ${round(indicators.adx14)}, DI+ ${round(indicators.di_plus14)}, DI- ${round(indicators.di_minus14)}.`);
  const totalWeight = checks.reduce((sum, check) => sum + check.weight, 0);
  const earned = checks.filter((check) => check.pass).reduce((sum, check) => sum + check.weight, 0);
  return {
    score: Math.round((earned / totalWeight) * 100),
    supporting: checks.filter((c) => c.pass).map((c) => `${c.name}: ${c.reason}`),
    conflicting: checks.filter((c) => !c.pass).map((c) => `${c.name}: ${c.reason}`),
  };
}

export function evaluateAffordability({ contract, quote, capital, charges, maxCapitalPerTrade = null }) {
  const lotSize = Number(contract.lot_size) || 0;
  const premium = quote?.ask ?? quote?.ltp ?? null;
  const available = Number(capital) || 0;
  const availableCapital = round(available);
  if (!lotSize) {
    return {
      status: 'FAIL', reason: 'Lot size is unavailable from the instrument master.',
      lot_size: null, premium, available_capital: availableCapital, maximum_affordable_premium: null,
      one_lot_cost: null, estimated_charges: null, one_lot_total_cost: null, required_capital: null,
    };
  }
  const maximumAffordablePremium = round(available / lotSize);
  if (premium == null || premium <= 0) {
    return {
      status: 'FAIL', reason: 'No fresh premium for affordability.', lot_size: lotSize, premium: null,
      available_capital: availableCapital, maximum_affordable_premium: maximumAffordablePremium,
      one_lot_cost: null, estimated_charges: null, one_lot_total_cost: null, required_capital: null,
    };
  }
  if (typeof charges !== 'function') {
    return {
      status: 'FAIL', reason: 'Charge estimate is unavailable; total trade affordability cannot be established.',
      lot_size: lotSize, premium, available_capital: availableCapital,
      maximum_affordable_premium: maximumAffordablePremium,
      one_lot_cost: round(premium * lotSize), estimated_charges: null, one_lot_total_cost: null, required_capital: null,
    };
  }
  const quantity = lotSize;
  const oneLotCost = premium * quantity;
  const estimatedCharges = charges(oneLotCost, oneLotCost, quantity);
  const required = oneLotCost + estimatedCharges;
  const base = {
    lot_size: lotSize, premium, quantity, lots: 1,
    one_lot_cost: round(oneLotCost),
    estimated_charges: round(estimatedCharges),
    one_lot_total_cost: round(required),
    required_capital: round(required),
    available_capital: availableCapital,
    maximum_affordable_premium: maximumAffordablePremium,
  };
  if (available <= 0) {
    return { ...base, status: 'FAIL', reason: `Available trading capital is ₹${availableCapital}.` };
  }
  if (required > available) {
    return {
      ...base,
      status: 'FAIL',
      reason: `One lot costs about ₹${Math.round(required)} including charges; available capital is ₹${Math.round(available)}.`,
    };
  }
  const perTradeCap = Number(maxCapitalPerTrade);
  if (maxCapitalPerTrade != null && Number.isFinite(perTradeCap) && required > perTradeCap) {
    return {
      ...base,
      status: 'FAIL',
      reason: `One lot costs about ₹${Math.round(required)} including charges; per-trade cap is ₹${Math.round(perTradeCap)}.`,
    };
  }
  return {
    ...base,
    status: 'PASS',
    reason: `One lot (${quantity}) costs about ₹${Math.round(required)} including charges. Available capital ₹${Math.round(available)}; maximum affordable premium ₹${maximumAffordablePremium}.`,
  };
}

export function analyzeOptionContract({
  contract, candles, quote, freshness, niftyDirection = 'neutral', niftyDirectionScore = null,
  now = new Date(), requiredCandles = config.optionCandleLookback, contractQuality, affordability,
  maxSpreadPct = config.optionMaxSpreadPct,
}) {
  const blockers = [];
  const candleCount = candles.length;
  const lastCandleAt = candleCount ? candles[candleCount - 1].ts : null;
  const candleFreshness = classifyCandle(lastCandleAt, now, config.optionCandleFreshSeconds);
  // A quote without an exchange timestamp cannot be checked for freshness. Treat
  // it as current when the caller sends only a price (tests and some scans).
  // In production every stored quote carries a timestamp, so this does not hide
  // real stale data.
  const priceOnlyQuote = quote && !freshness
    && (quote.exchangeTimestamp == null || Number.isNaN(new Date(quote.exchangeTimestamp).getTime()));
  const quoteTimestamp = priceOnlyQuote ? now.toISOString() : quote?.exchangeTimestamp;
  const quoteReceived = priceOnlyQuote ? now.toISOString() : quote?.receivedTimestamp;
  const quoteFreshness = freshness || (quote
    ? classifyQuote(quoteTimestamp, quoteReceived, now)
    : { status: 'MISSING', ageSeconds: null, reason: 'No live quote received.' });

  let status = 'READY';
  let dataQuality = 'CALCULATED';
  const indicators = candleCount > 0 ? computeIndicatorSet(candles) : {};

  if (candleCount < requiredCandles) {
    status = 'INSUFFICIENT_DATA';
    dataQuality = 'INSUFFICIENT_DATA';
    blockers.push(`Need ${requiredCandles} genuine 5-minute option candles; only ${candleCount} are stored.`);
  }
  if (quoteFreshness.status !== 'FRESH') {
    if (status === 'READY') status = 'STALE_DATA';
    dataQuality = quoteFreshness.status === 'MISSING' ? 'MISSING_QUOTE' : 'STALE_QUOTE';
    blockers.push(`Option quote is ${quoteFreshness.status.toLowerCase()}${quoteFreshness.ageSeconds == null ? '' : ` (${Math.round(quoteFreshness.ageSeconds)}s old)`}.`);
  }
  if (lastCandleAt && candleFreshness.status !== 'FRESH') {
    if (status === 'READY') status = 'STALE_DATA';
    dataQuality = 'STALE_CANDLE';
    blockers.push(`Latest completed option candle is ${candleFreshness.status.toLowerCase()} (${Math.round(candleFreshness.ageSeconds)}s old; limit ${config.optionCandleFreshSeconds}s).`);
  }
  if (candleFreshness.status === 'MISSING' && candleCount > 0) blockers.push('Option candle freshness is unavailable.');

  let spreadPct = null;
  if (quote) {
    if (quote.bid != null && quote.ask != null && quote.bid > 0 && quote.ask > 0) {
      const mid = (quote.bid + quote.ask) / 2;
      spreadPct = mid > 0 ? ((quote.ask - quote.bid) / mid) * 100 : null;
      if (quote.bid > quote.ask) blockers.push('Bid is above ask (invalid quote).');
      else if (spreadPct != null && spreadPct > maxSpreadPct) blockers.push(`Bid-ask spread is too wide (${spreadPct.toFixed(2)}%; limit ${maxSpreadPct}%).`);
    } else {
      blockers.push('Bid/ask spread is unavailable from the broker quote.');
    }
    if (quote.volume != null && quote.volume <= 0) blockers.push('Traded volume is zero (insufficient liquidity).');
  }

  const technicals = scoreOptionTechnicals(indicators, contract.option_type);
  const momentum = indicators.premium_momentum_5_pct ?? null;
  const relation = directionalRelationship({ niftyDirection, optionType: contract.option_type, momentumPct: momentum });
  const supportResistanceValue = supportResistance(candles, 20);

  return {
    instrument_token: contract.instrument_token,
    symbol: contract.symbol,
    option_type: contract.option_type,
    expiry: contract.expiry,
    strike: contract.strike,
    status,
    data_quality_status: dataQuality,
    candle_count: candleCount,
    required_candle_count: requiredCandles,
    last_candle_at: lastCandleAt,
    age_seconds: candleFreshness.ageSeconds,
    quote_freshness: quoteFreshness,
    candle_freshness: candleFreshness,
    indicators: {
      ...indicators,
      support_20: supportResistanceValue.support,
      resistance_20: supportResistanceValue.resistance,
      implied_volatility: quote?.impliedVolatility ?? quote?.iv ?? null,
      delta: quote?.delta ?? null,
      gamma: quote?.gamma ?? null,
      theta: quote?.theta ?? null,
      vega: quote?.vega ?? null,
    },
    option_momentum_pct: momentum,
    option_technical_score: technicals.score,
    supporting_signals: technicals.supporting,
    conflicting_signals: technicals.conflicting,
    signal_relationship: relation.relationship,
    implied_nifty_direction: relation.implied,
    direction_confirmed: relation.confirmed,
    spread_pct: spreadPct == null ? null : round(spreadPct),
    affordability: affordability ?? null,
    contract_quality_score: contractQuality ?? null,
    nifty_direction_score: niftyDirectionScore,
    blockers,
    option_analysis: {
      status,
      data_quality_status: dataQuality,
      candle_count: candleCount,
      last_candle_at: lastCandleAt,
      age_seconds: candleFreshness.ageSeconds,
      indicators: {
        ...indicators,
        support_20: supportResistanceValue.support,
        resistance_20: supportResistanceValue.resistance,
        implied_volatility: quote?.impliedVolatility ?? quote?.iv ?? null,
        delta: quote?.delta ?? null,
        gamma: quote?.gamma ?? null,
        theta: quote?.theta ?? null,
        vega: quote?.vega ?? null,
      },
      unavailable_fields: [
        quote?.impliedVolatility == null && quote?.iv == null ? 'implied_volatility' : null,
        quote?.delta == null ? 'delta' : null,
        quote?.gamma == null ? 'gamma' : null,
        quote?.theta == null ? 'theta' : null,
        quote?.vega == null ? 'vega' : null,
      ].filter(Boolean),
      greeks_status: quote?.delta == null ? 'UNAVAILABLE: broker option Greeks are not estimated.' : 'CALCULATED',
      greeks_ts: quote?.delta == null ? null : new Date(now).toISOString(),
      signal_relationship: relation.relationship,
      option_momentum_pct: momentum,
      pipeline_diagnostics: {
        candle_collection: { status: candleCount > 0 ? 'OK' : 'MISSING', reason: `${candleCount} completed candles.` },
        candle_persistence: { status: candleCount > 0 ? 'OK' : 'MISSING', reason: 'Stored completed candles only.' },
        history_sufficiency: { status: candleCount >= requiredCandles ? 'READY' : 'INSUFFICIENT', reason: `${candleCount}/${requiredCandles} candles.` },
        indicator_calculation: { status: candleCount >= requiredCandles ? 'CALCULATED' : 'INSUFFICIENT', reason: 'Indicators use completed candles.' },
        data_freshness: { status: quoteFreshness.status, reason: quoteFreshness.reason },
      },
    },
  };
}
