import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Dedicated test database only. Run this file alone.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(path.resolve(__dirname, '..', '.env'), 'utf8');
const rawUrl = (envText.match(/^KARNA_DATABASE_URL=(.*)$/m)?.[1] || '').trim().replace(/^["']|["']$/g, '');
const testUrl = new URL(rawUrl);
testUrl.pathname = '/karna_rebuild_test';
process.env.KARNA_DATABASE_URL = testUrl.toString();

const { query, one, many, closePool } = await import('../src/db.js');
const {
  ensureStrategyState, createStrategyVersion, assignPaperCandidate, promoteStrategyVersion,
  resolveStrategyRuntime,
} = await import('../src/services/strategy/strategyVersion.service.js');
const { runCycle, clearScannerSnapshot } = await import('../src/services/agent/agent.service.js');
const { processTick, flushTickQueue, clearLiveState } = await import('../src/services/market/tick.service.js');
const { resetCache } = await import('../src/services/market/instrument.service.js');
const { config } = await import('../src/config.js');
const { makeCandles } = await import('./helpers.js');

const SPOT_TOKEN = 99926000;
const OPTION_TOKEN = 5001;
const OPTION_SYMBOL = 'NIFTY31DEC2624000CE';
const EXPIRY = '2026-12-31';

async function resetDb() {
  await query(`TRUNCATE trading_strategy_events, trading_strategy_state, trading_strategy_versions,
    shadow_momentum_guard, trade_journal, trade_executions, orders, positions, trade_decisions,
    risk_state, daily_performance, risk_calculations, system_events, audit_logs, local_notifications,
    app_settings, risk_limits, paper_cash_ledger_entries, config_versions, strategy_versions,
    ticks, candles, option_chain_snapshots, indicator_snapshots, market_regimes, signals,
    instruments, expiries
    RESTART IDENTITY CASCADE`);
  await query(
    `INSERT INTO risk_limits (profile, max_daily_loss_pct, risk_per_trade_pct, max_trades_per_day, max_consecutive_losses,
       stop_loss_pct, target_pct, trailing_mode, trailing_stop_pct, trail_activation_pct, breakeven_activation_pct,
       quality_min_score, entry_spike_atr_multiple, entry_spike_pullback_pct, trailing_vol_multiplier,
       stop_atr_multiplier, stop_atr_max_pct, max_holding_minutes, eod_exit_time, allow_reentry_after_stop,
       reentry_cooldown_minutes, slippage_pct)
     VALUES ('default', 10, 6, 5, 5, 10, 40, 'ratchet', 25, 10, 8, 55, 2, 3, 2, 1.5, 20, 240, '15:05', true, 3, 0.25)`,
  );
  await query(
    `INSERT INTO app_settings (key, value) VALUES
      ('trading_capital', to_jsonb(20000::numeric)),
      ('trading_capital_live', to_jsonb(20000::numeric)),
      ('mode', to_jsonb('paper'::text)),
      ('max_trades_per_day', to_jsonb(5::int)),
      ('live_armed', to_jsonb(true::boolean)),
      ('agent_enabled', to_jsonb(true::boolean))`,
  );
  await query(
    `INSERT INTO instruments (instrument_token, exchange, segment, symbol, name, instrument_type, expiry, strike, option_type, lot_size)
     VALUES ($1,'NSE','NSE-CM','NIFTY','NIFTY 50','INDEX',NULL,NULL,NULL,NULL),
            ($2,'NSE','NSE-FO',$3,'NIFTY','OPTIDX',$4,24000,'CE',65)`,
    [SPOT_TOKEN, OPTION_TOKEN, OPTION_SYMBOL, EXPIRY],
  );
  await query(`INSERT INTO expiries (underlying, expiry, is_current) VALUES ('NIFTY', $1, true)`, [EXPIRY]);
}

async function setMode(mode) {
  await query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('mode', to_jsonb($1::text), now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [mode],
  );
}

// Seed enough PAPER history to pass the real validation gate so the guard-enabled
// version is promoted through the normal approved workflow.
async function seedPassingValidation(versionId) {
  const outcomes = ['W', 'W', 'L', 'W', 'L', 'W', 'L', 'W', 'L', 'W', 'W', 'W', 'L', 'W', 'L', 'W', 'L', 'L', 'W', 'B', 'B'];
  const decisionRows = [];
  for (let i = 0; i < 60; i += 1) {
    const ts = new Date(Date.UTC(2026, 10, 1, 5, 0, 0) + i * 86400000).toISOString();
    const condition = i % 2 === 0 ? 'TRENDING' : 'RANGING';
    const row = await one(
      `INSERT INTO trade_decisions (ts, decision, status, mode, strategy_version_id, market_condition, risk_calculation)
       VALUES ($1, 'BUY_CE', 'executed', 'paper', $2, $3::jsonb, '{}'::jsonb) RETURNING id`,
      [ts, versionId, JSON.stringify({ condition })],
    );
    decisionRows.push({ id: Number(row.id), ts });
  }
  for (let i = 0; i < outcomes.length; i += 1) {
    const { id, ts } = decisionRows[i];
    const outcome = outcomes[i];
    const net = outcome === 'W' ? 400 : outcome === 'L' ? -150 : 0;
    const gross = outcome === 'W' ? 420 : outcome === 'L' ? -130 : 20;
    const exitTime = new Date(new Date(ts).getTime() + 3600000).toISOString();
    await query(
      `INSERT INTO trade_journal (decision_id, mode, symbol, quantity, entry_price, exit_price, entry_time, exit_time,
         gross_pnl, charges, net_pnl, exit_reason)
       VALUES ($1, 'paper', $2, 65, 100, 110, $3, $4, $5, 20, $6, $7)`,
      [id, OPTION_SYMBOL, ts, exitTime, gross, net, outcome === 'W' ? 'TARGET' : outcome === 'L' ? 'STOP_LOSS' : 'MANUAL_EXIT'],
    );
  }
  // PAPER-only shadow evidence: 10 flagged completed trades, 8 losing, 1 profitable, 1 breakeven.
  const flagged = [0, 2, 4, 6, 8, 12, 14, 16, 17, 19];
  for (const index of flagged) {
    const { id, ts } = decisionRows[index];
    await query(
      `INSERT INTO shadow_momentum_guard (ts, mode, decision_id, decision_mode, symbol, option_type, live_premium,
         live_quote_at, quote_freshness, last_closed_candle_at, last_closed_close, divergence_pct, is_reentry_after_stop,
         guard_threshold_pct, would_block, would_block_a, would_block_d, data_status, snapshot_source, actual_decision, decision_status)
       VALUES ($1, 'paper', $2, 'paper', $3, 'CE', 94, $1, 'FRESH', $1, 100, -6, false, 5, true, true, false, 'OK', 'decision_selection', 'BUY_CE', 'executed')`,
      [ts, id, OPTION_SYMBOL],
    );
  }
}

async function insertCandles(token, candles) {
  for (const candle of candles) {
    await query(
      `INSERT INTO candles (instrument_token, interval, ts, open, high, low, close, volume, source, is_complete)
       VALUES ($1,'FIVE_MINUTE',$2,$3,$4,$5,$6,$7,'angel_one',true)`,
      [token, candle.ts, candle.open, candle.high, candle.low, candle.close, candle.volume],
    );
  }
}

// Real market data fixtures: NIFTY trending up, ATM CE premium trending up.
async function seedMarket(now) {
  const startTime = now.getTime() - 60 * 5 * 60_000;
  await insertCandles(SPOT_TOKEN, makeCandles({ count: 60, start: 23500, step: 10, direction: 'up', startTime }));
  await insertCandles(OPTION_TOKEN, makeCandles({ count: 60, start: 50, step: 1, direction: 'up', startTime }));
}

async function injectQuotes(now, optionAsk) {
  const iso = now.toISOString();
  processTick({
    instrumentToken: SPOT_TOKEN, ltp: 24100, bid: 24099.5, ask: 24100.5, volume: 100000, openInterest: null,
    exchangeTimestamp: iso, receivedTimestamp: iso, source: 'test',
  });
  processTick({
    instrumentToken: OPTION_TOKEN, ltp: optionAsk, bid: optionAsk - 0.5, ask: optionAsk, volume: 60000, openInterest: 120000,
    exchangeTimestamp: iso, receivedTimestamp: iso, source: 'test',
  });
  await flushTickQueue();
}

function decisionFingerprint(row) {
  const risk = row.risk_calculation ?? {};
  const guard = risk.momentum_guard ?? null;
  return {
    decision: row.decision,
    option_type: row.option_type,
    instrument_token: row.instrument_token == null ? null : Number(row.instrument_token),
    symbol: row.symbol,
    strike: row.strike == null ? null : Number(row.strike),
    expiry: row.expiry ? String(row.expiry).slice(0, 10) : null,
    entry_price: row.entry_price == null ? null : Number(row.entry_price),
    stop_loss: row.stop_loss == null ? null : Number(row.stop_loss),
    target: row.target == null ? null : Number(row.target),
    quantity: row.quantity == null ? null : Number(row.quantity),
    lots: row.lots == null ? null : Number(row.lots),
    max_risk: row.max_risk == null ? null : Number(row.max_risk),
    status: row.status,
    strategy_version_id: Number(row.strategy_version_id),
    quality_total: row.quality_score?.total ?? null,
    reasons: row.reasons ?? [],
    risk_allowed: risk.allowed ?? null,
    plan: risk.plan ?? null,
    guard_enabled: guard?.enabled ?? null,
    guard_applicable: guard?.applicable ?? null,
    guard_would_block: guard?.would_block ?? null,
    guard_data_status: guard?.data_status ?? null,
    guard_divergence_pct: guard?.divergence_pct ?? null,
    guard_reason: guard?.reason ?? null,
    strategy_version_in_risk: risk.strategy_version_id ?? null,
    strategy_hash_in_risk: risk.strategy_definition_hash ?? null,
  };
}

const SIGNAL = {};
const state = {};

test.before(async () => {
  await resetDb();
  await ensureStrategyState();
  const v2 = await createStrategyVersion({
    name: 'Momentum guard enabled',
    description: 'Shared active version used for the PAPER/LIVE cycle parity test.',
    definition: { entry: { momentum_guard: { enabled: true, threshold_pct: 5, scope: 'all' } } },
    actor: 'tester',
  });
  await assignPaperCandidate(v2.id, 'tester', 'PAPER test before promotion.');
  await seedPassingValidation(v2.id);
  const promoted = await promoteStrategyVersion(v2.id, {
    actor: 'owner', approvalPhrase: 'PROMOTE v2', reason: 'PAPER validation passed.',
  });
  assert.equal(promoted.state.active_version_id, v2.id);
  assert.equal(promoted.state.paper_version_id, null);
  state.version = promoted.promoted;
  // Remove the synthetic validation history so the cycle test starts clean.
  await query(`DELETE FROM shadow_momentum_guard`);
  await query(`DELETE FROM trade_journal`);
  await query(`DELETE FROM trade_decisions`);
  await query(`DELETE FROM risk_state`);
  await query(`DELETE FROM daily_performance`);
  await query(`DELETE FROM risk_calculations`);

  // The fixture "now" is 11:01 IST on a Wednesday, inside the trading window.
  state.now = new Date('2026-12-16T05:31:00.000Z');
  resetCache();
  clearLiveState();
  clearScannerSnapshot();
  await seedMarket(state.now);
});

test.after(async () => {
  clearLiveState();
  clearScannerSnapshot();
  await closePool();
});

async function runModeCycle(mode, now) {
  await setMode(mode);
  const result = await runCycle({ execute: false, source: 'test', now });
  assert.equal(result.mode, mode);
  return result;
}

test('real analysis and cycle path: PAPER and LIVE with the one shared guard-enabled version make the same entry decision', async () => {
  const previousLiveEnabled = config.liveTradingEnabled;
  config.liveTradingEnabled = true;
  try {
    const now = state.now;
    // Premium 108 vs last closed candle close 110: -1.82% divergence, above the 5% guard.
    await injectQuotes(now, 108);

    // One shared active strategy version resolves for both modes.
    const paperStrategy = await resolveStrategyRuntime('paper');
    const liveStrategy = await resolveStrategyRuntime('live');
    assert.equal(paperStrategy.version_id, state.version.id);
    assert.equal(liveStrategy.version_id, state.version.id);
    assert.equal(paperStrategy.scope, 'active');
    assert.equal(liveStrategy.scope, 'active');
    assert.equal(liveStrategy.definition.entry.momentum_guard.enabled, true);

    const paper = await runModeCycle('paper', now);
    const live = await runModeCycle('live', now);

    assert.equal(paper.signal.final_decision, 'BUY_CE', `paper signal reasons: ${paper.signal.reasons.join(' | ')} | ce selection: ${JSON.stringify(paper.scanner.contracts?.CE?.selection?.reason)} | blockers: ${JSON.stringify(paper.scanner.contracts?.CE?.contracts?.[0]?.blockers)} | nifty: ${paper.signal.market_direction}`);
    assert.equal(live.signal.final_decision, 'BUY_CE', `live signal reasons: ${live.signal.reasons.join(' | ')}`);
    assert.equal(paper.decision_status, 'proposed', `paper blocked: ${paper.reasons.join(' | ')}`);
    assert.equal(live.decision_status, 'proposed', `live blocked: ${live.reasons.join(' | ')}`);

    const paperFp = decisionFingerprint(paper.decision);
    const liveFp = decisionFingerprint(live.decision);
    assert.deepEqual(liveFp, paperFp, 'PAPER and LIVE must produce the same entry decision');
    assert.equal(paperFp.decision, 'BUY_CE');
    assert.equal(paperFp.symbol, OPTION_SYMBOL);
    assert.equal(paperFp.entry_price, 108);
    assert.equal(paperFp.status, 'proposed');
    assert.equal(paperFp.strategy_version_id, state.version.id);
    assert.equal(paperFp.strategy_version_in_risk, state.version.id);
    assert.equal(paperFp.strategy_hash_in_risk, state.version.definition_hash);
    assert.equal(paperFp.guard_enabled, true);
    assert.equal(paperFp.guard_would_block, false);
    assert.equal(paperFp.guard_divergence_pct, -1.82);
    assert.equal(paperFp.guard_data_status, 'OK');
    assert.ok(paperFp.plan?.ok, 'position plan must be valid for both modes');
    assert.ok(Number(paperFp.quantity) > 0);

    // Scanner output reports the same shared version for both modes.
    assert.equal(paper.scanner.strategy.version_id, live.scanner.strategy.version_id);
    assert.equal(paper.scanner.strategy.definition_hash, live.scanner.strategy.definition_hash);
    assert.equal(paper.scanner.strategy.momentum_guard.enabled, true);
    assert.equal(live.scanner.strategy.momentum_guard.enabled, true);

    // PAPER-only observational shadow row was written for the PAPER run, and no LIVE order exists.
    const shadow = await many(`SELECT mode, decision_id FROM shadow_momentum_guard`);
    assert.equal(shadow.length, 1);
    assert.equal(shadow[0].mode, 'paper');
    assert.equal(Number(shadow[0].decision_id), Number(paper.decision.id));
    const liveOrders = await one(`SELECT count(*)::int AS c FROM orders WHERE mode = 'live'`);
    assert.equal(liveOrders.c, 0);
    const paperOrders = await one(`SELECT count(*)::int AS c FROM orders`);
    assert.equal(paperOrders.c, 0, 'execute=false places no order');

    SIGNAL.allowed = { paper: paperFp, live: liveFp };
  } finally {
    config.liveTradingEnabled = previousLiveEnabled;
  }
});

test('real analysis and cycle path: with the guard enabled, PAPER and LIVE both block the same entry at the same divergence', async () => {
  const previousLiveEnabled = config.liveTradingEnabled;
  config.liveTradingEnabled = true;
  try {
    const now = new Date('2026-12-16T05:33:00.000Z');
    // Premium 80 vs last closed candle close 110: -27.27% divergence, below the -5% threshold.
    await injectQuotes(now, 80);

    const paper = await runModeCycle('paper', now);
    const live = await runModeCycle('live', now);

    assert.equal(paper.signal.final_decision, 'BUY_CE', `paper signal reasons: ${paper.signal.reasons.join(' | ')} | ce selection: ${JSON.stringify(paper.scanner.contracts?.CE?.selection?.reason)} | blockers: ${JSON.stringify(paper.scanner.contracts?.CE?.contracts?.[0]?.blockers)}`);
    assert.equal(live.signal.final_decision, 'BUY_CE', `live signal reasons: ${live.signal.reasons.join(' | ')}`);
    assert.equal(paper.decision_status, 'blocked');
    assert.equal(live.decision_status, 'blocked');

    const paperFp = decisionFingerprint(paper.decision);
    const liveFp = decisionFingerprint(live.decision);
    assert.deepEqual(liveFp, paperFp, 'PAPER and LIVE guard blocks must be identical');
    assert.equal(paperFp.decision, 'BUY_CE');
    assert.equal(paperFp.symbol, OPTION_SYMBOL);
    assert.equal(paperFp.status, 'blocked');
    assert.equal(paperFp.strategy_version_id, state.version.id);
    assert.equal(paperFp.guard_enabled, true);
    assert.equal(paperFp.guard_applicable, true);
    assert.equal(paperFp.guard_would_block, true);
    assert.equal(paperFp.guard_data_status, 'OK');
    assert.equal(paperFp.guard_divergence_pct, -27.27);
    assert.match(paperFp.guard_reason, /Momentum guard \(all entries, 5%\)/);
    assert.ok(paperFp.reasons.some((reason) => /Momentum guard \(all entries, 5%\)/.test(reason)),
      `guard block reason missing: ${JSON.stringify(paperFp.reasons)}`);
    assert.equal(paperFp.risk_allowed, false);
    assert.ok(paperFp.plan?.ok, 'the entry block comes from the momentum guard, not the position plan');
    assert.ok(!paperFp.reasons.some((reason) => /below the minimum/i.test(reason)),
      'the entry block is not caused by the trade quality score');

    // The allowed scenario differed only because the divergence was above the threshold.
    assert.equal(SIGNAL.allowed.paper.guard_would_block, false);
    assert.equal(SIGNAL.allowed.live.guard_would_block, false);
    assert.notEqual(SIGNAL.allowed.paper.status, paperFp.status);

    // Stored decision rows are isolated by mode and both tagged with the shared version.
    const rows = await many(
      `SELECT id, mode, status, strategy_version_id, (risk_calculation->'momentum_guard'->>'would_block')::boolean AS would_block
         FROM trade_decisions WHERE id = ANY($1::bigint[]) ORDER BY id`,
      [[paper.decision.id, live.decision.id]],
    );
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((row) => row.mode).sort(), ['live', 'paper']);
    for (const row of rows) {
      assert.equal(row.status, 'blocked');
      assert.equal(Number(row.strategy_version_id), state.version.id);
      assert.equal(row.would_block, true);
    }
    const shadowRows = await one(`SELECT count(*)::int AS c FROM shadow_momentum_guard WHERE mode = 'paper'`);
    assert.ok(shadowRows.c >= 1);
    const liveOrders = await one(`SELECT count(*)::int AS c FROM orders`);
    assert.equal(liveOrders.c, 0, 'no order was placed in either mode');
  } finally {
    config.liveTradingEnabled = previousLiveEnabled;
  }
});
