import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(path.resolve(__dirname, '..', '.env'), 'utf8');
const rawUrl = (envText.match(/^KARNA_DATABASE_URL=(.*)$/m)?.[1] || '').trim().replace(/^["']|["']$/g, '');
const testUrl = new URL(rawUrl);
testUrl.pathname = '/karna_rebuild_test';
process.env.KARNA_DATABASE_URL = testUrl.toString();

const { query, one } = await import('../src/db.js');
const { placeLiveExit } = await import('../src/services/execution/execution.service.js');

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
}

async function insertLivePosition() {
  const decision = await one(`INSERT INTO trade_decisions (decision, mode, status) VALUES ('ENTER','live','executed') RETURNING id`);
  const position = await one(
    `INSERT INTO positions (decision_id, mode, instrument_token, symbol, option_type, lot_size, quantity,
                            entry_price, current_price, stop_loss, target, trail_activation, trailing_mode,
                            initial_stop_loss, highest_price, status, entry_reason, opened_at, entry_charges)
     VALUES ($1,'live',5001,'NIFTY29DEC2625250PE','PE',65,65,60,60,54,84,66,'ratchet',54,60,'OPEN','test',now(),30) RETURNING *`,
    [decision.id],
  );
  return position;
}

const opts = (broker, decisionPrice = 72) => ({
  decisionPrice,
  broker,
  session: { jwt: 'test-jwt' },
  cred: { api_key: 'test-key', client_id: 'test-client' },
});

test('live exit pending: keeps position open and blocks duplicate SELL order', async () => {
  await resetDb();
  const position = await insertLivePosition();
  let placeCalls = 0;
  const broker = {
    async placeOrder() { placeCalls += 1; return { data: { orderid: 'LIVE-1' } }; },
    async getOrderBook() { return [{ orderid: 'LIVE-1', status: 'open', averageprice: 0, filledshares: 0 }]; },
  };

  const first = await placeLiveExit(position, 'TRAILING_STOP', opts(broker));
  assert.equal(first.pending, true);
  assert.equal(first.ok, false);

  const second = await placeLiveExit(position, 'TRAILING_STOP', opts(broker));
  assert.equal(second.pending, true);
  assert.equal(placeCalls, 1, 'second call must not submit another SELL order');

  const open = await one(`SELECT status FROM positions WHERE id = $1`, [position.id]);
  assert.equal(open.status, 'OPEN');
  const sellOrders = await one(`SELECT count(*)::int AS count FROM orders WHERE decision_id = $1 AND side = 'SELL' AND mode = 'live'`, [position.decision_id]);
  assert.equal(sellOrders.count, 1);
});

test('live exit complete: closes position at actual broker fill price and records decision price', async () => {
  await resetDb();
  const position = await insertLivePosition();
  const broker = {
    async placeOrder() { return { data: { orderid: 'LIVE-2' } }; },
    async getOrderBook() { return [{ orderid: 'LIVE-2', status: 'complete', averageprice: 72.5, filledshares: 65 }]; },
  };

  const result = await placeLiveExit(position, 'TRAILING_STOP', opts(broker, 72));
  assert.equal(result.ok, true);
  assert.equal(result.status, 'COMPLETE');
  assert.equal(result.price, 72.5);

  const closed = await one(`SELECT status, exit_price, exit_reason FROM positions WHERE id = $1`, [position.id]);
  assert.equal(closed.status, 'CLOSED');
  assert.equal(Number(closed.exit_price), 72.5);
  assert.equal(closed.exit_reason, 'TRAILING_STOP');

  const order = await one(`SELECT status, filled_price FROM orders WHERE broker_order_id = 'LIVE-2'`);
  assert.equal(order.status, 'COMPLETE');
  assert.equal(Number(order.filled_price), 72.5);

  const execution = await one(`SELECT price FROM trade_executions WHERE position_id = $1 AND execution_type = 'EXIT'`, [position.id]);
  assert.equal(Number(execution.price), 72.5);

  const journal = await one(`SELECT exit_price, features FROM trade_journal WHERE position_id = $1`, [position.id]);
  assert.equal(Number(journal.exit_price), 72.5);
  assert.equal(Number(journal.features.exit_decision_price), 72);
  assert.equal(Number(journal.features.exit_slippage), 0.5);
});

test('live exit rejected: keeps position open and records rejection', async () => {
  await resetDb();
  const position = await insertLivePosition();
  const broker = {
    async placeOrder() { return { data: { orderid: 'LIVE-3' } }; },
    async getOrderBook() { return [{ orderid: 'LIVE-3', status: 'rejected', text: 'RMS margin', averageprice: 0, filledshares: 0 }]; },
  };

  const result = await placeLiveExit(position, 'STOP_LOSS', opts(broker));
  assert.equal(result.ok, false);
  assert.equal(result.status, 'REJECTED');

  const open = await one(`SELECT status FROM positions WHERE id = $1`, [position.id]);
  assert.equal(open.status, 'OPEN');
  const order = await one(`SELECT status, rejection_reason FROM orders WHERE broker_order_id = 'LIVE-3'`);
  assert.equal(order.status, 'REJECTED');
  assert.equal(order.rejection_reason, 'RMS margin');
});

test('live exit partial fill: does not close the full position', async () => {
  await resetDb();
  const position = await insertLivePosition();
  const broker = {
    async placeOrder() { return { data: { orderid: 'LIVE-4' } }; },
    async getOrderBook() { return [{ orderid: 'LIVE-4', status: 'partially_filled', averageprice: 71, filledshares: 30 }]; },
  };

  const result = await placeLiveExit(position, 'TRAILING_STOP', opts(broker));
  assert.equal(result.ok, false);
  assert.equal(result.pending, true);
  const open = await one(`SELECT status FROM positions WHERE id = $1`, [position.id]);
  assert.equal(open.status, 'OPEN');
});
