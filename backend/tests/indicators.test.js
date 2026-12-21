import test from 'node:test';
import assert from 'node:assert/strict';
import { ema, sma, rsi, macd, atr, adx, supertrend, vwap, computeIndicatorSet } from '../src/lib/indicators.js';
import { makeCandles } from './helpers.js';

test('SMA and EMA are deterministic and correctly seeded', () => {
  const values = [1, 2, 3, 4, 5, 6];
  assert.deepEqual(sma(values, 3), [null, null, 2, 3, 4, 5]);
  const emaValues = ema(values, 3);
  assert.equal(emaValues[1], null);
  assert.equal(emaValues[2], 2);
  assert.ok(emaValues[5] > 4 && emaValues[5] < 6);
});

test('RSI returns 100 for a strictly rising series and 0 for falling', () => {
  const up = Array.from({ length: 30 }, (_, i) => 100 + i);
  const down = Array.from({ length: 30 }, (_, i) => 200 - i);
  const upRsi = rsi(up, 14);
  const downRsi = rsi(down, 14);
  assert.equal(upRsi[29], 100);
  assert.equal(downRsi[29], 0);
});

test('Indicators need minimum history and return null before lookback', () => {
  const short = makeCandles({ count: 5 });
  const set = computeIndicatorSet(short);
  assert.equal(set.ema21, null);
  assert.equal(set.rsi14, null);
  assert.equal(set.adx14, null);
});

test('Supertrend flips direction between rising and falling series', () => {
  const up = makeCandles({ count: 80, direction: 'up' });
  const down = makeCandles({ count: 80, start: 30000, direction: 'down' });
  const upSt = supertrend(up, 10, 3);
  const downSt = supertrend(down, 10, 3);
  assert.equal(upSt.direction[79], 1);
  assert.equal(downSt.direction[79], -1);
});

test('MACD, ATR, ADX and VWAP produce finite values on full series', () => {
  const candles = makeCandles({ count: 100, direction: 'up' });
  const closes = candles.map((c) => c.close);
  const m = macd(closes);
  assert.ok(Number.isFinite(m.histogram[99]));
  assert.ok(Number.isFinite(atr(candles, 14)[99]));
  const a = adx(candles, 14);
  assert.ok(Number.isFinite(a.adx[99]));
  assert.ok(Number.isFinite(vwap(candles)[99]));
  const set = computeIndicatorSet(candles);
  assert.ok(set.ema7 > set.ema21);
  assert.equal(set.supertrend_direction, 1);
});
