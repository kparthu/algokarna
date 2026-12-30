// Deterministic technical indicators. Pure functions over candle arrays.
// Candle shape: { ts, open, high, low, close, volume }

export function sma(values, period) {
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

export function ema(values, period) {
  const out = new Array(values.length).fill(null);
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let prev = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  out[period - 1] = prev;
  for (let i = period; i < values.length; i += 1) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

export function rsi(values, period = 14) {
  const out = new Array(values.length).fill(null);
  if (values.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i += 1) {
    const diff = values[i] - values[i - 1];
    if (diff >= 0) gain += diff;
    else loss -= diff;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < values.length; i += 1) {
    const diff = values[i] - values[i - 1];
    const up = diff > 0 ? diff : 0;
    const down = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + up) / period;
    avgLoss = (avgLoss * (period - 1) + down) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

export function macd(values, fast = 12, slow = 26, signalPeriod = 9) {
  const fastEma = ema(values, fast);
  const slowEma = ema(values, slow);
  const macdLine = values.map((_, i) =>
    fastEma[i] == null || slowEma[i] == null ? null : fastEma[i] - slowEma[i],
  );
  const valid = macdLine.map((v) => v ?? 0);
  const signal = ema(valid, signalPeriod);
  const histogram = macdLine.map((v, i) =>
    v == null || signal[i] == null ? null : v - signal[i],
  );
  return { macdLine, signal, histogram };
}

export function trueRange(candles) {
  return candles.map((c, i) => {
    if (i === 0) return c.high - c.low;
    const prevClose = candles[i - 1].close;
    return Math.max(c.high - c.low, Math.abs(c.high - prevClose), Math.abs(c.low - prevClose));
  });
}

export function atr(candles, period = 14) {
  const tr = trueRange(candles);
  const out = new Array(candles.length).fill(null);
  if (tr.length < period) return out;
  let prev = tr.slice(0, period).reduce((a, b) => a + b, 0) / period;
  out[period - 1] = prev;
  for (let i = period; i < tr.length; i += 1) {
    prev = (prev * (period - 1) + tr[i]) / period;
    out[i] = prev;
  }
  return out;
}

// Wilder ADX/DI.
export function adx(candles, period = 14) {
  const n = candles.length;
  const out = { adx: new Array(n).fill(null), plusDi: new Array(n).fill(null), minusDi: new Array(n).fill(null) };
  if (n <= period) return out;
  const tr = trueRange(candles);
  const plusDm = new Array(n).fill(0);
  const minusDm = new Array(n).fill(0);
  for (let i = 1; i < n; i += 1) {
    const up = candles[i].high - candles[i - 1].high;
    const down = candles[i - 1].low - candles[i].low;
    plusDm[i] = up > down && up > 0 ? up : 0;
    minusDm[i] = down > up && down > 0 ? down : 0;
  }
  let smTr = tr.slice(1, period + 1).reduce((a, b) => a + b, 0);
  let smPlus = plusDm.slice(1, period + 1).reduce((a, b) => a + b, 0);
  let smMinus = minusDm.slice(1, period + 1).reduce((a, b) => a + b, 0);
  const dx = new Array(n).fill(null);
  for (let i = period; i < n; i += 1) {
    if (i > period) {
      smTr = smTr - smTr / period + tr[i];
      smPlus = smPlus - smPlus / period + plusDm[i];
      smMinus = smMinus - smMinus / period + minusDm[i];
    }
    const pdi = smTr === 0 ? 0 : (100 * smPlus) / smTr;
    const mdi = smTr === 0 ? 0 : (100 * smMinus) / smTr;
    out.plusDi[i] = pdi;
    out.minusDi[i] = mdi;
    const denom = pdi + mdi;
    dx[i] = denom === 0 ? 0 : (100 * Math.abs(pdi - mdi)) / denom;
  }
  let prevAdx = null;
  for (let i = period * 2; i < n; i += 1) {
    const window = dx.slice(i - period + 1, i + 1).filter((v) => v != null);
    if (window.length < period) continue;
    if (prevAdx == null) {
      prevAdx = window.reduce((a, b) => a + b, 0) / window.length;
    } else {
      prevAdx = (prevAdx * (period - 1) + dx[i]) / period;
    }
    out.adx[i] = prevAdx;
  }
  return out;
}

// Supertrend (period, multiplier) returning current trend line and direction.
export function supertrend(candles, period = 10, multiplier = 3) {
  const n = candles.length;
  const out = { value: new Array(n).fill(null), direction: new Array(n).fill(null) };
  if (n < period) return out;
  const atrValues = atr(candles, period);
  const finalUpper = new Array(n).fill(null);
  const finalLower = new Array(n).fill(null);
  let dir = 1;
  for (let i = 0; i < n; i += 1) {
    if (atrValues[i] == null) continue;
    const hl2 = (candles[i].high + candles[i].low) / 2;
    const basicUpper = hl2 + multiplier * atrValues[i];
    const basicLower = hl2 - multiplier * atrValues[i];
    if (i === 0 || finalUpper[i - 1] == null) {
      finalUpper[i] = basicUpper;
      finalLower[i] = basicLower;
      dir = 1;
    } else {
      finalUpper[i] =
        basicUpper < finalUpper[i - 1] || candles[i - 1].close > finalUpper[i - 1]
          ? basicUpper
          : finalUpper[i - 1];
      finalLower[i] =
        basicLower > finalLower[i - 1] || candles[i - 1].close < finalLower[i - 1]
          ? basicLower
          : finalLower[i - 1];
      if (dir === 1 && candles[i].close < finalLower[i]) dir = -1;
      else if (dir === -1 && candles[i].close > finalUpper[i]) dir = 1;
      else if (dir === 1) {
        // stay long
      }
    }
    out.direction[i] = dir;
    out.value[i] = dir === 1 ? finalLower[i] : finalUpper[i];
  }
  return out;
}

export function vwap(candles) {
  const out = new Array(candles.length).fill(null);
  // Session VWAP: reset when the IST calendar day changes.
  let cumulativePv = 0;
  let cumulativeVolume = 0;
  let lastDay = null;
  for (let i = 0; i < candles.length; i += 1) {
    const day = new Date(candles[i].ts).toISOString().slice(0, 10);
    if (day !== lastDay) {
      cumulativePv = 0;
      cumulativeVolume = 0;
      lastDay = day;
    }
    const typical = (candles[i].high + candles[i].low + candles[i].close) / 3;
    const volume = Number(candles[i].volume) || 0;
    cumulativePv += typical * volume;
    cumulativeVolume += volume;
    out[i] = cumulativeVolume > 0 ? cumulativePv / cumulativeVolume : null;
  }
  return out;
}

// Bollinger Bands: middle band is the simple moving average, bands are +/- multiplier standard deviations.
export function bollingerBands(values, period = 20, multiplier = 2) {
  const middle = sma(values, period);
  const upper = new Array(values.length).fill(null);
  const lower = new Array(values.length).fill(null);
  for (let i = period - 1; i < values.length; i += 1) {
    if (middle[i] == null) continue;
    let sumSq = 0;
    for (let j = i - period + 1; j <= i; j += 1) {
      const diff = values[j] - middle[i];
      sumSq += diff * diff;
    }
    const stdDev = Math.sqrt(sumSq / period);
    upper[i] = middle[i] + multiplier * stdDev;
    lower[i] = middle[i] - multiplier * stdDev;
  }
  return { middle, upper, lower };
}

export function volumeRatio(candles, period = 20) {
  const volumes = candles.map((c) => Number(c.volume) || 0);
  const avg = sma(volumes, period);
  const last = volumes.length - 1;
  if (last < 0 || avg[last] == null) return null;
  return avg[last] > 0 ? volumes[last] / avg[last] : null;
}

export function volumeAccelerationPct(candles, period = 5) {
  if (candles.length < period * 2) return null;
  const volumes = candles.map((c) => Number(c.volume) || 0);
  const recent = volumes.slice(-period).reduce((a, b) => a + b, 0);
  const prior = volumes.slice(-period * 2, -period).reduce((a, b) => a + b, 0);
  if (prior === 0) return null;
  return ((recent - prior) / prior) * 100;
}

export function premiumMomentumPct(candles, bars = 5) {
  if (candles.length <= bars) return null;
  const last = candles[candles.length - 1].close;
  const past = candles[candles.length - 1 - bars].close;
  if (!past) return null;
  return ((last - past) / past) * 100;
}

export function supportResistance(candles, period = 20) {
  const slice = candles.slice(-period);
  if (!slice.length) return { support: null, resistance: null };
  return {
    support: Math.min(...slice.map((c) => c.low)),
    resistance: Math.max(...slice.map((c) => c.high)),
  };
}

// Simple market structure: higher highs/higher lows vs lower highs/lower lows.
export function marketStructure(candles, lookback = 10) {
  if (candles.length < lookback * 2) return 'UNKNOWN';
  const recent = candles.slice(-lookback);
  const prior = candles.slice(-lookback * 2, -lookback);
  const rHigh = Math.max(...recent.map((c) => c.high));
  const pHigh = Math.max(...prior.map((c) => c.high));
  const rLow = Math.min(...recent.map((c) => c.low));
  const pLow = Math.min(...prior.map((c) => c.low));
  if (rHigh > pHigh && rLow > pLow) return 'HIGHER_HIGHS';
  if (rHigh < pHigh && rLow < pLow) return 'LOWER_LOWS';
  return 'RANGE';
}

export function computeIndicatorSet(candles) {
  const closes = candles.map((c) => c.close);
  const n = candles.length;
  const last = (arr) => (arr.length ? arr[n - 1] ?? null : null);
  const ema7 = last(ema(closes, 7));
  const ema21 = last(ema(closes, 21));
  const rsi14 = last(rsi(closes, 14));
  const macdResult = macd(closes);
  const adxResult = adx(candles, 14);
  const st = supertrend(candles, 10, 3);
  const bollinger = bollingerBands(closes, 20, 2);
  const vwapSeries = vwap(candles);
  const atrSeries = atr(candles, 14);
  const sr = supportResistance(candles, 20);
  return {
    ema7,
    ema21,
    rsi14,
    macd: last(macdResult.macdLine),
    macd_signal: last(macdResult.signal),
    macd_histogram: last(macdResult.histogram),
    adx14: last(adxResult.adx),
    di_plus14: last(adxResult.plusDi),
    di_minus14: last(adxResult.minusDi),
    supertrend_10_3: last(st.value),
    supertrend_direction: last(st.direction),
    bb_middle_20: last(bollinger.middle),
    bb_upper_20: last(bollinger.upper),
    bb_lower_20: last(bollinger.lower),
    vwap: last(vwapSeries),
    atr14: last(atrSeries),
    support_20: sr.support,
    resistance_20: sr.resistance,
    volume_ratio20: volumeRatio(candles, 20),
    volume_acceleration_pct: volumeAccelerationPct(candles, 5),
    premium_momentum_5_pct: premiumMomentumPct(candles, 5),
    market_structure: marketStructure(candles, 10),
    last_close: n ? closes[n - 1] : null,
  };
}
