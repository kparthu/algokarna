import test from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { listModels } from '../src/services/ai/ollama.service.js';
import { errorHandler } from '../src/lib/errors.js';
import pg from 'pg';
import { mapBrokerOrderStatus, placeLiveEntry } from '../src/services/execution/execution.service.js';
import { toDateString } from '../src/services/market/instrument.service.js';

test('Scenario 18: broker order rejection is mapped explicitly and never treated as success', () => {
  assert.equal(mapBrokerOrderStatus('complete'), 'COMPLETE');
  assert.equal(mapBrokerOrderStatus('rejected'), 'REJECTED');
  assert.equal(mapBrokerOrderStatus('open'), 'OPEN');
  assert.equal(mapBrokerOrderStatus('pending'), 'OPEN');
  assert.equal(mapBrokerOrderStatus('anything-else'), 'OPEN');
});

test('Live entries are refused while live trading is disabled by configuration', async () => {
  const previous = config.liveTradingEnabled;
  config.liveTradingEnabled = false;
  try {
    assert.equal(config.liveTradingEnabled, false);
    await assert.rejects(
      () => placeLiveEntry({ decision: { id: 1 }, contract: {}, quantity: 1, entryPrice: 1, plan: {} }),
      /Live trading is disabled/,
    );
    await assert.rejects(
      () => import('../src/services/execution/execution.service.js').then((m) => m.setMode('live', 'LIVE TRADE')),
      /Live trading is disabled/,
    );
  } finally {
    config.liveTradingEnabled = previous;
  }
});

test('Scenario 19: unavailable Ollama is reported offline, never faked', async () => {
  const previous = config.ollamaUrl;
  config.ollamaUrl = 'http://127.0.0.1:1';
  config.ollamaTimeoutMs = 500;
  try {
    const result = await listModels();
    assert.equal(result.reachable, false);
    assert.equal(result.status, 'offline');
    assert.deepEqual(result.models, []);
    assert.ok(result.error);
  } finally {
    config.ollamaUrl = previous;
  }
});

test('Scenario 20: PostgreSQL connection failure surfaces as an error, not silent success', async () => {
  const pool = new pg.Pool({ connectionString: 'postgresql://postgres@127.0.0.1:1/none', connectionTimeoutMillis: 500 });
  await assert.rejects(() => pool.query('SELECT 1'));
  await pool.end().catch(() => {});
});

test('API error handler returns JSON with a status code', () => {
  const res = {
    headersSent: false,
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  const error = new Error('boom');
  error.status = 422;
  errorHandler(error, { method: 'POST', path: '/api/test' }, res, () => {});
  assert.equal(res.statusCode, 422);
  assert.equal(res.body.detail, 'boom');
});

test('Scenario 11: expiry dates are normalised to calendar dates', () => {
  assert.equal(toDateString('2026-12-22'), '2026-12-22');
  assert.equal(toDateString(new Date('2026-12-22T00:00:00.000Z')), '2026-12-22');
  assert.equal(toDateString(null), null);
});
