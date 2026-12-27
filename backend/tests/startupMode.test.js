import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Dedicated test database only. Run this file alone (DB tests share one database).
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(path.resolve(__dirname, '..', '.env'), 'utf8');
const rawUrl = (envText.match(/^KARNA_DATABASE_URL=(.*)$/m)?.[1] || '').trim().replace(/^["']|["']$/g, '');
const testUrl = new URL(rawUrl);
testUrl.pathname = '/karna_rebuild_test';
process.env.KARNA_DATABASE_URL = testUrl.toString();

const { query, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { encryptSecret } = await import('../src/lib/crypto.js');
const { getMode, getLiveArmed, applyStartupMode } = await import('../src/services/execution/execution.service.js');

async function resetDb() {
  await query(`TRUNCATE users, sessions, app_settings, broker_credentials, broker_sessions, instruments, expiries,
    ticks, candles, option_chain_snapshots, indicator_snapshots, market_regimes, signals, trade_decisions, orders,
    positions, trade_executions, trade_journal, risk_limits, risk_state, daily_performance, ai_analyses,
    training_runs, model_versions, training_datasets, backtest_runs, backtest_trades, system_events, audit_logs,
    stop_modifications, risk_calculations, config_versions, strategy_versions, performance_snapshots, paper_cash_ledger_entries,
    local_notifications
    RESTART IDENTITY CASCADE`);
  await query(`INSERT INTO users (username, display_name, role) VALUES ('operator','Operator','operator')`);
  await query(`INSERT INTO risk_limits (profile) VALUES ('default')`);
  await query(
    `INSERT INTO app_settings (key, value) VALUES
      ('trading_capital', to_jsonb(6500::numeric)),
      ('mode', to_jsonb('paper'::text)),
      ('live_armed', to_jsonb(false::boolean))`,
  );
}

async function seedConnectedBroker() {
  await query(
    `INSERT INTO broker_credentials (client_id, api_key_encrypted, pin_encrypted, totp_secret_encrypted, is_active)
     VALUES ('TESTCLIENT', $1, $2, $3, true)`,
    [encryptSecret('test-api-key'), encryptSecret('1234'), encryptSecret('JBSWY3DPEHPK3PXP')],
  );
  await query(
    `INSERT INTO broker_sessions (client_id, jwt_encrypted, feed_token_encrypted, refresh_token_encrypted, status, expires_at, last_connected_at, last_verified_at)
     VALUES ('TESTCLIENT', $1, $2, $3, 'connected', now() + interval '12 hours', now(), now())`,
    [encryptSecret('test-jwt'), encryptSecret('test-feed'), encryptSecret('test-refresh')],
  );
}

async function startMockBroker() {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    if (req.method === 'GET' && req.url === '/rest/secure/angelbroking/user/v1/getRMS') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: true,
        data: { net: 20000, availablecash: 15000, m2mrealized: 0, m2munrealized: 0 },
      }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: false, message: 'Not found in mock broker.' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test.after(async () => {
  await closePool();
});

test('KARNA_START_IN_LIVE arms LIVE on startup and reports live-armed state', async () => {
  const previous = {
    startInLive: config.startInLive,
    liveTradingEnabled: config.liveTradingEnabled,
    angelBaseUrl: config.angelBaseUrl,
  };
  const broker = await startMockBroker();
  config.startInLive = true;
  config.liveTradingEnabled = true;
  config.angelBaseUrl = broker.url;
  try {
    await resetDb();
    await seedConnectedBroker();

    const result = await applyStartupMode();

    assert.deepEqual(result, { ok: true, mode: 'live', live_armed: true });
    assert.equal(await getMode(), 'live');
    assert.equal(await getLiveArmed(), true);
    const capital = await one(`SELECT value FROM app_settings WHERE key = 'trading_capital_live'`);
    assert.equal(Number(capital.value), 20000);
    const paths = broker.requests.map((r) => r.url);
    assert.deepEqual(paths, ['/rest/secure/angelbroking/user/v1/getRMS']);
    assert.equal(paths.some((url) => /placeOrder|modifyOrder|cancelOrder/.test(url)), false);
  } finally {
    config.startInLive = previous.startInLive;
    config.liveTradingEnabled = previous.liveTradingEnabled;
    config.angelBaseUrl = previous.angelBaseUrl;
    await broker.close();
  }
});

test('KARNA_START_IN_LIVE=false starts in PAPER even when the saved mode is LIVE', async () => {
  const previous = { startInLive: config.startInLive, liveTradingEnabled: config.liveTradingEnabled };
  config.startInLive = false;
  config.liveTradingEnabled = true;
  try {
    await resetDb();
    await query(`UPDATE app_settings SET value = to_jsonb('live'::text) WHERE key = 'mode'`);
    await query(`UPDATE app_settings SET value = to_jsonb(true::boolean) WHERE key = 'live_armed'`);

    const result = await applyStartupMode();

    assert.deepEqual(result, { ok: true, mode: 'paper', live_armed: false });
    assert.equal(await getMode(), 'paper');
    assert.equal(await getLiveArmed(), false);
  } finally {
    config.startInLive = previous.startInLive;
    config.liveTradingEnabled = previous.liveTradingEnabled;
  }
});

test('KARNA_START_IN_LIVE falls back to PAPER and disarms live when startup fails', async () => {
  const previous = {
    startInLive: config.startInLive,
    liveTradingEnabled: config.liveTradingEnabled,
    angelBaseUrl: config.angelBaseUrl,
  };
  config.startInLive = true;
  config.liveTradingEnabled = true;
  try {
    await resetDb();
    // No broker credentials or session: the LIVE startup check must fail safely.
    await query(`UPDATE app_settings SET value = to_jsonb('live'::text) WHERE key = 'mode'`);
    await query(`UPDATE app_settings SET value = to_jsonb(true::boolean) WHERE key = 'live_armed'`);

    const result = await applyStartupMode();

    assert.equal(result.ok, false);
    assert.equal(result.mode, 'paper');
    assert.equal(result.live_armed, false);
    assert.match(result.error, /connected Angel One session/i);
    assert.equal(await getMode(), 'paper');
    assert.equal(await getLiveArmed(), false);
  } finally {
    config.startInLive = previous.startInLive;
    config.liveTradingEnabled = previous.liveTradingEnabled;
    config.angelBaseUrl = previous.angelBaseUrl;
  }
});
