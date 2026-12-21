import { config } from '../../config.js';

export function classifyQuote(exchangeTimestamp, receivedTimestamp = new Date(), now = new Date()) {
  if (!exchangeTimestamp) {
    return { status: 'MISSING', ageSeconds: null, reason: 'Quote has no exchange timestamp.' };
  }
  const ageSeconds = Math.max(0, (now.getTime() - new Date(exchangeTimestamp).getTime()) / 1000);
  if (ageSeconds <= config.quoteLiveSeconds) {
    return { status: 'FRESH', ageSeconds, reason: 'Quote is live.' };
  }
  if (ageSeconds <= config.quoteDelayedSeconds) {
    return { status: 'DELAYED', ageSeconds, reason: `Quote is ${Math.round(ageSeconds)}s old.` };
  }
  return { status: 'STALE', ageSeconds, reason: `Quote is stale (${Math.round(ageSeconds)}s old).` };
}

export function classifyCandle(lastCandleAt, now = new Date(), maxAgeSeconds = config.candleFreshSeconds) {
  if (!lastCandleAt) {
    return { status: 'MISSING', ageSeconds: null, reason: 'No completed candle is stored.' };
  }
  const ageSeconds = Math.max(0, (now.getTime() - new Date(lastCandleAt).getTime()) / 1000);
  if (ageSeconds <= maxAgeSeconds) {
    return { status: 'FRESH', ageSeconds, reason: 'Latest completed candle is fresh.' };
  }
  return { status: 'STALE', ageSeconds, reason: `Latest completed candle is ${Math.round(ageSeconds)}s old.` };
}

export function validateCandle(candle) {
  const { open, high, low, close } = candle;
  const values = [open, high, low, close];
  if (values.some((v) => !Number.isFinite(v) || v < 0)) {
    return { valid: false, reason: 'Candle has non-finite or negative prices.' };
  }
  if (high < low) return { valid: false, reason: 'Candle high is below low.' };
  if (high < Math.max(open, close) || low > Math.min(open, close)) {
    return { valid: false, reason: 'Candle OHLC bounds are inconsistent.' };
  }
  if (candle.volume != null && (!Number.isFinite(Number(candle.volume)) || Number(candle.volume) < 0)) {
    return { valid: false, reason: 'Candle volume is invalid.' };
  }
  return { valid: true, reason: null };
}

export function validateTick(tick) {
  if (!tick || tick.instrumentToken == null) return { valid: false, reason: 'Tick has no instrument token.' };
  const ltp = Number(tick.ltp);
  if (!Number.isFinite(ltp) || ltp <= 0) return { valid: false, reason: 'Tick LTP is missing or non-positive.' };
  if (tick.bid != null && Number(tick.bid) < 0) return { valid: false, reason: 'Tick bid is negative.' };
  if (tick.ask != null && Number(tick.ask) < 0) return { valid: false, reason: 'Tick ask is negative.' };
  return { valid: true, reason: null };
}
