import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyQuote, classifyCandle, validateCandle, validateTick } from '../src/services/market/freshness.service.js';
import { parseStreamPacket } from '../src/services/broker/angel.feed.js';
import { RateLimiter } from '../src/lib/rateLimiter.js';

function buildSnapPacket({ token, ltp, volume, oi, bid, ask, timestampMs }) {
  const buf = Buffer.alloc(379);
  buf.writeUInt8(3, 0); // SnapQuote
  buf.writeUInt8(2, 1); // NSE_FO
  buf.write(token, 2, 'ascii');
  buf.writeBigInt64LE(1n, 27);
  buf.writeBigInt64LE(BigInt(timestampMs), 35);
  buf.writeBigInt64LE(BigInt(Math.round(ltp * 100)), 43);
  buf.writeBigInt64LE(BigInt(volume), 67);
  buf.writeBigInt64LE(BigInt(oi), 131);
  // best buy (entry 0) at 147, price at +10
  buf.writeBigInt64LE(BigInt(Math.round(bid * 100)), 157);
  // best sell (entry 5) at 147+100=247, price at +10=257
  buf.writeBigInt64LE(BigInt(Math.round(ask * 100)), 257);
  return buf;
}

test('Angel SmartStream SnapQuote binary packet parses token, LTP, volume, OI and bid/ask', () => {
  const ts = Date.UTC(2026, 11, 16, 4, 0, 0);
  const packet = buildSnapPacket({ token: '43851', ltp: 123.45, volume: 90210, oi: 55000, bid: 123.2, ask: 123.7, timestampMs: ts });
  const parsed = parseStreamPacket(packet);
  assert.equal(parsed.token, '43851');
  assert.equal(parsed.mode, 3);
  assert.equal(parsed.exchangeType, 2);
  assert.equal(parsed.ltp, 123.45);
  assert.equal(parsed.volume, 90210);
  assert.equal(parsed.openInterest, 55000);
  assert.equal(parsed.bid, 123.2);
  assert.equal(parsed.ask, 123.7);
  assert.equal(parsed.exchangeTimestamp, new Date(ts).toISOString());
});

test('Scenario 7: WebSocket disconnect is reported and old quotes stay stale, not tradeable', async () => {
  const { angelFeed } = await import('../src/services/broker/angel.feed.js');
  const { processTick, getLatestQuoteWithFreshness, clearLiveState } = await import('../src/services/market/tick.service.js');
  clearLiveState();
  const now = new Date();
  const old = new Date(now.getTime() - 120_000).toISOString();
  processTick({ instrumentToken: 99002, ltp: 100, exchangeTimestamp: old, receivedTimestamp: now.toISOString(), source: 'test' });
  const live = await getLatestQuoteWithFreshness(99002, now);
  assert.equal(live.freshness.status, 'STALE');
  angelFeed.stop();
  assert.equal(angelFeed.status().connected, false);
  assert.equal(angelFeed.status().state, 'DISCONNECTED');
  clearLiveState();
});

test('Quote freshness distinguishes fresh, delayed, stale and missing', () => {
  const now = new Date('2026-12-16T05:00:00.000Z');
  assert.equal(classifyQuote(new Date(now.getTime() - 2000).toISOString(), now, now).status, 'FRESH');
  assert.equal(classifyQuote(new Date(now.getTime() - 30_000).toISOString(), now, now).status, 'DELAYED');
  assert.equal(classifyQuote(new Date(now.getTime() - 120_000).toISOString(), now, now).status, 'STALE');
  assert.equal(classifyQuote(null, now, now).status, 'MISSING');
});

test('Candle freshness never calls old data fresh', () => {
  const now = new Date('2026-12-16T05:00:00.000Z');
  assert.equal(classifyCandle(new Date(now.getTime() - 60_000).toISOString(), now).status, 'FRESH');
  assert.equal(classifyCandle(new Date(now.getTime() - 3600_000).toISOString(), now).status, 'STALE');
  assert.equal(classifyCandle(null, now).status, 'MISSING');
});

test('Invalid candle OHLC and invalid ticks are rejected', () => {
  assert.equal(validateCandle({ open: 10, high: 5, low: 4, close: 6, volume: 1 }).valid, false);
  assert.equal(validateCandle({ open: 10, high: 12, low: 9, close: 11, volume: 1 }).valid, true);
  assert.equal(validateTick({ instrumentToken: 1, ltp: 0 }).valid, false);
  assert.equal(validateTick({ instrumentToken: 1, ltp: 100, bid: 99, ask: 101 }).valid, true);
});

test('Duplicate ticks are detected by token, timestamp and price', async () => {
  const { processTick, clearLiveState } = await import('../src/services/market/tick.service.js');
  clearLiveState();
  const ts = new Date().toISOString();
  const tick = { instrumentToken: 99001, ltp: 100, exchangeTimestamp: ts, receivedTimestamp: ts, source: 'test' };
  const first = processTick(tick);
  const second = processTick(tick);
  assert.equal(first.accepted, true);
  assert.equal(second.accepted, false);
  assert.equal(second.duplicate, true);
  clearLiveState();
});

test('Rate limiter applies exponential cooldown after rate-limit errors', () => {
  const limiter = new RateLimiter({ minIntervalMs: 0, maxPerMinute: 100, cooldownMs: 1000 });
  assert.equal(limiter.canRequest().allowed, true);
  const first = limiter.markRateLimited(50);
  assert.equal(first, 1000);
  assert.equal(limiter.canRequest().allowed, false);
  const second = limiter.markRateLimited(50);
  assert.equal(second, 2000);
  assert.equal(limiter.stats.rateLimitErrors, 2);
});
