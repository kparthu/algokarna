import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// This suite uses a dedicated test database only. It never touches the app database.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(path.resolve(__dirname, '..', '.env'), 'utf8');
const rawUrl = (envText.match(/^KARNA_DATABASE_URL=(.*)$/m)?.[1] || '').trim().replace(/^["']|["']$/g, '');
const testUrl = new URL(rawUrl);
testUrl.pathname = '/karna_rebuild_test';
process.env.KARNA_DATABASE_URL = testUrl.toString();

const { pool, query, closePool } = await import('../src/db.js');
const { login, dailyCode } = await import('../src/services/auth.service.js');
const {
  evaluateEntryGate, getRiskState, recordTradeClosed, buildPositionPlan, computeRiskLimits, computeDailyPnl,
  setEmergencyLock, getEmergencyLock, updateRiskLimits, logRiskCalculation,
  riskLimitsPayload, riskExposure,
} = await import('../src/services/risk.service.js');
const { placePaperEntry, closePosition, getOpenPositions, setMode, applyTrailingStop } = await import('../src/services/execution/execution.service.js');
const { runBacktest, runTrailingComparison } = await import('../src/services/backtest.service.js');
const { reportSummary } = await import('../src/services/reports.service.js');
const { readiness, trainOutcomeModel } = await import('../src/services/training.service.js');
const { getPerformanceIntelligence } = await import('../src/services/performance.service.js');
const { scanSide } = await import('../src/services/analysis/selection.service.js');
const { processTick, clearLiveState } = await import('../src/services/market/tick.service.js');
const { todayIst } = await import('../src/lib/time.js');
const { makeCandles } = await import('./helpers.js');
const { config } = await import('../src/config.js');
const { mapLiveAccountSnapshot } = await import('../src/services/broker/broker.service.js');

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
      ('max_trades_per_day', to_jsonb(1::int)),
      ('agent_enabled', to_jsonb(true::boolean))`,
  );
  await query(
    `INSERT INTO instruments (instrument_token, exchange, segment, symbol, name, instrument_type, strike, option_type, lot_size)
     VALUES (99926000,'NSE','NSE-CM','NIFTY','NIFTY 50','INDEX',NULL,NULL,NULL),
            (5001,'NSE','NSE-FO','NIFTY2612224000CE','NIFTY','OPTIDX',24000,'CE',65)`,
  );
}

function buildDecisionRow() {
  return { id: null };
}

test.before(async () => {
  await resetDb();
});

test.after(async () => {
  await closePool();
});

test('Daily access code rotates by IST date and wrong code is rejected', async () => {
  const code = dailyCode(new Date('2026-12-16T06:00:00.000Z'));
  assert.equal(code, '16122026');
  console.log('DEBUG CODE', JSON.stringify(code), 'today', dailyCode(), 'match', code === dailyCode());
  await assert.rejects(
    () => login('00000000', { ip: '127.0.0.2', headers: {}, socket: {} }),
    /Access code rejected/,
  );
  console.log('BEFORE LOGIN', JSON.stringify(code), dailyCode()); const result = await login(dailyCode(), { ip: '127.0.0.3', headers: {}, socket: {} });
  assert.ok(result.token.length > 20);
  assert.ok(result.csrf.length > 10);
  const session = await query(`SELECT count(*)::int AS count FROM sessions WHERE revoked_at IS NULL`);
  assert.equal(session.rows[0].count, 1);
});

test('Scenario 14 & 15: daily loss and consecutive-loss limits block new entries', async () => {
  await resetDb();
  const early = new Date('2026-12-16T03:30:00.000Z'); // 09:00 IST, before market and before 10:00
  const earlyGate = await evaluateEntryGate({ mode: 'paper', now: early });
  assert.equal(earlyGate.allowed, false);
  assert.ok(earlyGate.reasons.some((r) => /closed|10:00/i.test(r)));

  const validTime = new Date('2026-12-16T05:00:00.000Z'); // 10:30 IST
  let gate = await evaluateEntryGate({ mode: 'paper', now: validTime });
  assert.equal(gate.allowed, true);

  await recordTradeClosed({ day: '2026-12-16', mode: 'paper', netPnl: -650 });
  gate = await evaluateEntryGate({ mode: 'paper', now: validTime });
  assert.equal(gate.allowed, false);
  assert.ok(gate.reasons.some((r) => /Daily loss limit/i.test(r)));
  const state = await getRiskState('2026-12-16', 'paper');
  assert.equal(state.halted, true);

  // Consecutive losses check separately.
  await query(`UPDATE risk_state SET realised_pnl = 0, halted = false, halt_reason = NULL, consecutive_losses = 0, trades_opened = 0 WHERE day = '2026-12-16' AND mode = 'paper'`);
  await recordTradeClosed({ day: '2026-12-16', mode: 'paper', netPnl: -10 });
  await recordTradeClosed({ day: '2026-12-16', mode: 'paper', netPnl: -10 });
  const afterTwo = await getRiskState('2026-12-16', 'paper');
  assert.equal(afterTwo.consecutive_losses, 2);
  assert.equal(afterTwo.halted, true);
  assert.match(afterTwo.halt_reason, /Consecutive-loss limit/);
});

test('Scenario 16 & 17: paper entry persists, duplicate entry is blocked, close reconciles and journals', async () => {
  await resetDb();
  const now = new Date('2026-12-16T05:00:00.000Z');
  const decisionRes = await query(
    `INSERT INTO trade_decisions (ts, decision, option_type, instrument_token, symbol, expiry, strike, entry_price, confidence, status, mode, reasons)
     VALUES ($1,'BUY_CE','CE',5001,'NIFTY2612224000CE','2026-12-22',24000,120,70,'proposed','paper','[]'::jsonb) RETURNING *`,
    [now.toISOString()],
  );
  const decision = decisionRes.rows[0];
  const contract = {
    instrument_token: 5001, symbol: 'NIFTY2612224000CE', option_type: 'CE', expiry: '2026-12-22', strike: 24000, lot_size: 65,
  };
  const plan = buildPositionPlan({
    limits: { capital: 6500, max_capital_per_trade: 6500, stop_loss_pct: 20, target_pct: 40, trailing_stop_pct: 15, trail_activation_pct: 20 },
    entryPremium: 90, lotSize: 65, mode: 'paper',
  });
  const opened = await placePaperEntry({ decision, contract, entryPrice: 90, plan, reason: 'test entry', now });
  assert.equal(opened.position.status, 'OPEN');
  assert.equal(opened.order.status, 'COMPLETE');
  assert.equal(opened.order.client_order_id.startsWith('paper-'), true);

  // Restart simulation: read the open position from the persistent ledger.
  const open = await getOpenPositions('paper');
  assert.equal(open.length, 1);
  assert.equal(open[0].symbol, 'NIFTY2612224000CE');

  // Duplicate submission cannot create a second position.
  await assert.rejects(
    () => placePaperEntry({ decision, contract, entryPrice: 90, plan, reason: 'duplicate', now }),
    /already open|duplicate/i,
  );

  const closed = await closePosition(opened.position.id, { exitPrice: 108, reason: 'TARGET', mode: 'paper' });
  assert.equal(closed.status, 'CLOSED');
  assert.equal(closed.gross_pnl, Math.round((108 - 90) * 65 * 100) / 100);
  assert.ok(closed.charges_total > 0);
  assert.ok(closed.net_pnl < closed.gross_pnl);
  assert.equal((await getOpenPositions('paper')).length, 0);

  const journal = await query(`SELECT count(*)::int AS count FROM trade_journal WHERE mode = 'paper'`);
  assert.equal(journal.rows[0].count, 1);
  const summary = await reportSummary('daily', 'paper');
  assert.equal(summary.totals.trades, 1);
  assert.equal(summary.totals.wins, 1);
});

test('Scenario 11: expiry change selects the stored expiry contracts without mixing dates', async () => {
  await resetDb();
  await query(
    `INSERT INTO expiries (underlying, expiry, is_current) VALUES ('NIFTY','2026-12-22',true),('NIFTY','2026-12-29',false)`,
  );
  const rows = await query(
    `SELECT expiry::date::text AS expiry FROM expiries WHERE underlying = 'NIFTY' AND is_current = true`,
  );
  assert.equal(rows.rows.length, 1);
  assert.equal(rows.rows[0].expiry, '2026-12-22');
});

test('Backtest is reproducible and uses stored candles only', async () => {
  await resetDb();
  const candles = makeCandles({ count: 90, start: 20000, step: 8, direction: 'up', startTime: Date.UTC(2026, 11, 16, 3, 45) });
  for (const candle of candles) {
    await query(
      `INSERT INTO candles (instrument_token, interval, ts, open, high, low, close, volume, source, is_complete)
       VALUES (99926000,'FIVE_MINUTE',$1,$2,$3,$4,$5,$6,'angel_one',true)`,
      [candle.ts, candle.open, candle.high, candle.low, candle.close, candle.volume],
    );
  }
  const body = { strategy_id: 1, timeframe: '5m', start: '2026-12-16', end: '2026-12-16', capital: 6500, stop_loss_pct: 20, target_pct: 40 };
  const first = await runBacktest(body);
  const second = await runBacktest(body);
  assert.deepEqual(first.metrics, second.metrics);
  assert.equal(first.candles, 90);
  assert.ok('max_drawdown' in first.metrics && 'profit_factor' in first.metrics && 'expectancy' in first.metrics);
  assert.ok(first.note.includes('proxy'));
  const stored = await query(`SELECT count(*)::int AS count FROM backtest_runs`);
  assert.equal(stored.rows[0].count, 2);
});

test('Training requires enough verified samples before a run is allowed', async () => {
  await resetDb();
  const status = await readiness();
  assert.equal(status.ready, false);
  assert.equal(status.samples, 0);
  assert.ok(status.feature_names.length > 0);
  await assert.rejects(() => trainOutcomeModel('tester'), /labeled|samples/i);
});

test('Live mode cannot be enabled from the API when configuration disables it', async () => {
  const previous = config.liveTradingEnabled;
  config.liveTradingEnabled = false;
  try {
    await assert.rejects(() => setMode('live', 'LIVE TRADE'), /disabled/);
    const paper = await setMode('paper');
    assert.equal(paper.mode, 'paper');
  } finally {
    config.liveTradingEnabled = previous;
  }
});

async function insertDecision(now, symbol = 'NIFTY2612224000CE') {
  const res = await query(
    `INSERT INTO trade_decisions (ts, decision, option_type, instrument_token, symbol, expiry, strike, entry_price, confidence, status, mode, reasons)
     VALUES ($1,'BUY_CE','CE',5001,$2,'2026-12-22',24000,20,70,'proposed','paper','[]'::jsonb) RETURNING *`,
    [now.toISOString(), symbol],
  );
  return res.rows[0];
}

const TEST_CONTRACT = {
  instrument_token: 5001, symbol: 'NIFTY2612224000CE', option_type: 'CE', expiry: '2026-12-22', strike: 24000, lot_size: 65,
};

test('Risk engine: per-trade risk budget, emergency lock persistence and hard ceilings', async () => {
  await resetDb();
  const limits = await computeRiskLimits();
  assert.equal(limits.max_trades_per_day, 1);
  assert.equal(limits.risk_budget, 390);
  assert.equal(limits.trailing_mode, 'fixed_pct');
  assert.equal(limits.allow_reentry_after_stop, true);

  const rejected = buildPositionPlan({ limits, entryPremium: 90, lotSize: 65, mode: 'paper' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.reason, /risk budget/);

  const now = new Date('2026-12-16T05:00:00.000Z'); // 10:30 IST
  const allowed = await evaluateEntryGate({ mode: 'paper', now });
  assert.equal(allowed.allowed, true);
  assert.ok(Array.isArray(allowed.checks) && allowed.checks.some((c) => c.key === 'daily_loss_limit'));

  await setEmergencyLock(true, 'test emergency');
  const locked = await evaluateEntryGate({ mode: 'paper', now });
  assert.equal(locked.allowed, false);
  assert.ok(locked.reasons.some((r) => /Emergency risk lock/i.test(r)));
  assert.equal((await getEmergencyLock()).active, true);
  await setEmergencyLock(false, null);
  assert.equal((await getEmergencyLock()).active, false);

  await assert.rejects(() => updateRiskLimits({ max_trades_per_day: 9 }), /hard limit/);
  await assert.rejects(() => updateRiskLimits({ max_daily_loss_pct: 25 }), /hard risk limit/);
  await assert.rejects(() => updateRiskLimits({ risk_per_trade_pct: 12 }), /hard risk limit/);
  const reentryOff = await updateRiskLimits({ allow_reentry_after_stop: false });
  assert.equal(reentryOff.allow_reentry_after_stop, false);
  const reentryOn = await updateRiskLimits({ allow_reentry_after_stop: true });
  assert.equal(reentryOn.allow_reentry_after_stop, true);

  await logRiskCalculation({ mode: 'paper', decisionId: null, allowed: false, reasons: ['test'], inputs: {}, result: {} });
  const logged = await query(`SELECT count(*)::int AS count FROM risk_calculations`);
  assert.equal(logged.rows[0].count, 1);
});

test('Live opening balance from RMS is reused by risk limits and open positions are not subtracted twice', async () => {
  await resetDb();
  const snapshot = mapLiveAccountSnapshot({
    net: '10000.00',
    availablecash: '4000.00',
    m2mrealized: '0.00',
    m2munrealized: '0.00',
  });
  assert.equal(snapshot.configured, 10000);
  assert.equal(snapshot.available, 4000);
  assert.ok(snapshot.available < snapshot.configured, 'available cash is lower because open positions use margin');

  // The open live position uses 3000 of margin. RMS available cash already reflects it.
  await query(
    `INSERT INTO positions (mode, symbol, option_type, quantity, entry_price, status)
     VALUES ('live','NIFTYTESTCE','CE',30,100,'OPEN')`,
  );

  const state = await getRiskState('2026-12-16', 'live', { accountSnapshot: snapshot });
  assert.equal(state.limits.capital, 10000, 'risk limits reuse the RMS opening balance once');
  assert.equal(state.limits.risk_budget, 600);
  assert.equal(state.available_capital, 4000, 'open-position margin is not subtracted a second time');
  assert.equal(state.equity, 10000);
});

test('Risk engine: daily loss uses realised + unrealised P&L + charges', async () => {
  await resetDb();
  const now = new Date('2026-12-16T05:00:00.000Z');
  const limits = await computeRiskLimits();
  const plan = buildPositionPlan({ limits, entryPremium: 20, lotSize: 65, mode: 'paper' });
  assert.equal(plan.ok, true);
  const decision = await insertDecision(now);
  const opened = await placePaperEntry({ decision, contract: TEST_CONTRACT, entryPrice: 20, plan, reason: 'test entry', now });

  await query(`UPDATE positions SET current_price = 1 WHERE id = $1`, [opened.position.id]);
  const daily = await computeDailyPnl({ day: '2026-12-16', mode: 'paper' });
  assert.equal(daily.realised_pnl, 0);
  assert.ok(daily.open_charges > 0);
  assert.ok(daily.unrealised_net < (1 - 20) * 65, 'unrealised P&L must have charges deducted');
  assert.ok(daily.day_pnl <= -1235);
  assert.equal(daily.loss_breached, true);

  const gate = await evaluateEntryGate({ mode: 'paper', now });
  assert.ok(gate.reasons.some((r) => /Daily loss limit/i.test(r)));
});

test('Risk engine: stop-exit re-entry is allowed as a second trade within the daily cap', async () => {
  await resetDb();
  await updateRiskLimits({ max_trades_per_day: 2 });
  const now = new Date('2026-12-16T05:00:00.000Z');
  const day = todayIst(now);
  const limits = await computeRiskLimits();
  assert.equal(limits.max_trades_per_day, 2);
  assert.equal(limits.allow_reentry_after_stop, true);
  const plan = buildPositionPlan({ limits, entryPremium: 20, lotSize: 65, mode: 'paper' });
  const decision = await insertDecision(now);
  const opened = await placePaperEntry({ decision, contract: TEST_CONTRACT, entryPrice: 20, plan, reason: 'test entry', now });

  let position = (await query(`SELECT * FROM positions WHERE id = $1`, [opened.position.id])).rows[0];
  assert.equal(Number(position.initial_stop_loss), 16);
  const first = await applyTrailingStop({ position, price: 30, limits, atrValue: null });
  assert.equal(first.stop, 25.5);
  position = (await query(`SELECT * FROM positions WHERE id = $1`, [opened.position.id])).rows[0];
  assert.equal(Number(position.trailing_stop), 25.5);
  // Repeated monitor tick with a lower price must not move the stop or add history.
  const second = await applyTrailingStop({ position, price: 26, limits, atrValue: null });
  assert.equal(second.stop, 25.5);
  const history = await query(`SELECT * FROM stop_modifications WHERE position_id = $1`, [opened.position.id]);
  assert.equal(history.rows.length, 1);
  assert.equal(history.rows[0].old_stop, null);
  assert.equal(Number(history.rows[0].new_stop), 25.5);
  assert.ok(Number(history.rows[0].new_stop) >= Number(position.initial_stop_loss));

  // Close with STOP_LOSS. Re-entry is allowed, so the second daily trade slot stays open.
  await query(`UPDATE positions SET status = 'CLOSED', exit_reason = 'STOP_LOSS' WHERE id = $1`, [opened.position.id]);
  await recordTradeClosed({
    day, mode: 'paper', netPnl: -300, grossPnl: -250, charges: 50, tradeId: opened.position.id, exitReason: 'STOP_LOSS',
  });
  const state = await getRiskState(day, 'paper');
  assert.equal(state.reentry_blocked, false);
  assert.equal(state.last_exit_reason, 'STOP_LOSS');
  assert.equal(state.trades_opened, 1);
  const gate = await evaluateEntryGate({ mode: 'paper', now });
  assert.equal(gate.allowed, true);
  assert.ok(!gate.reasons.some((r) => /Re-entry after STOP_LOSS/i.test(r)));
  assert.ok(gate.checks.some((c) => c.key === 'daily_trade_cap' && c.status === 'PASS'));
});

test('Performance intelligence computes after-cost metrics, MFE/MAE fields and weaknesses', async () => {
  await resetDb();
  const now = new Date('2026-12-16T05:00:00.000Z');
  const limits = await computeRiskLimits();
  const plan = buildPositionPlan({ limits, entryPremium: 20, lotSize: 65, mode: 'paper' });
  const decision = await insertDecision(now);
  const opened = await placePaperEntry({ decision, contract: TEST_CONTRACT, entryPrice: 20, plan, reason: 'test entry', now });
  await closePosition(opened.position.id, { exitPrice: 28, reason: 'TARGET', mode: 'paper' });

  const perf = await getPerformanceIntelligence({ mode: 'paper', persist: true, actor: 'tester' });
  assert.equal(perf.metrics.trades, 1);
  assert.equal(perf.metrics.win_rate, 100);
  assert.ok(perf.metrics.net_pnl > 0);
  assert.ok(perf.metrics.charges_total > 0);
  assert.ok(perf.metrics.charges_per_trade > 0);
  assert.ok('avg_mfe' in perf.metrics && 'avg_mae' in perf.metrics && 'exit_efficiency_pct' in perf.metrics);
  assert.ok(perf.weaknesses.some((w) => /Small sample/i.test(w.finding)));
  assert.ok(perf.snapshot_id > 0);
  const snapshot = await query(`SELECT count(*)::int AS count FROM performance_snapshots`);
  assert.equal(snapshot.rows[0].count, 1);
});

// ---- Contract-selection rules through scanSide (stored data + live quote) ----

async function insertOptionSeries(token, candles) {
  for (const c of candles) {
    await query(
      `INSERT INTO candles (instrument_token, interval, ts, open, high, low, close, volume, source, is_complete)
       VALUES ($1,'FIVE_MINUTE',$2,$3,$4,$5,$6,$7,'angel_one',true)`,
      [token, c.ts, c.open, c.high, c.low, c.close, c.volume],
    );
  }
}

function selectionRiskLimits(overrides = {}) {
  return {
    capital: 20000,
    max_capital_per_trade: 20000,
    max_daily_loss: 2000,
    risk_budget: 2000,
    risk_per_trade_pct: 10,
    stop_loss_pct: 10,
    stop_atr_multiplier: 0,
    stop_atr_max_pct: 20,
    target_pct: 40,
    trail_activation_pct: 10,
    trailing_stop_pct: 25,
    trailing_mode: 'ratchet',
    slippage_pct: 0.25,
    entry_spike_atr_multiple: 2,
    entry_spike_pullback_pct: 3,
    ...overrides,
  };
}

function freshOptionQuote(token, ask, ltp, now) {
  return processTick({
    instrumentToken: token, ltp, bid: ask - 0.5, ask, volume: 50000, openInterest: 100000,
    exchangeTimestamp: now.toISOString(), receivedTimestamp: now.toISOString(), source: 'test',
  });
}

const SELECTION_NIFTY = { direction: 'bullish', direction_scores: { CE: 80, PE: 20 }, families: [] };

async function seedTwoCeContracts(now) {
  await query(
    `INSERT INTO instruments (instrument_token, exchange, segment, symbol, name, instrument_type, strike, option_type, lot_size)
     VALUES (5002,'NSE','NSE-FO','NIFTY2612224150CE','NIFTY','OPTIDX',24150,'CE',65)`,
  );
  // Expensive top-ranked contract (ATM) and a cheaper lower-ranked strike.
  await insertOptionSeries(5001, makeCandles({ count: 50, start: 80, step: 1, direction: 'up', startTime: now.getTime() - 50 * 300_000 }));
  await insertOptionSeries(5002, makeCandles({ count: 50, start: 15, step: 0.5, direction: 'up', startTime: now.getTime() - 50 * 300_000 }));
  freshOptionQuote(5001, 130, 130, now);
  freshOptionQuote(5002, 40, 40, now);
  return [
    { instrument_token: 5001, symbol: 'NIFTY2612224000CE', expiry: '2026-12-22', strike: 24000, option_type: 'CE', lot_size: 65 },
    { instrument_token: 5002, symbol: 'NIFTY2612224150CE', expiry: '2026-12-22', strike: 24150, option_type: 'CE', lot_size: 65 },
  ];
}

test('scanSide: skips a setup that exceeds the risk budget for a cheaper strike that fits', async () => {
  await resetDb();
  clearLiveState();
  const now = new Date('2026-12-16T06:00:00.000Z');
  const contracts = await seedTwoCeContracts(now);
  const scan = await scanSide({
    side: 'CE', contracts, expiry: '2026-12-22', spot: 24000, capital: 20000,
    niftyAnalysis: SELECTION_NIFTY, now,
    riskLimits: selectionRiskLimits({ risk_budget: 600, risk_per_trade_pct: 6 }),
  });
  const top = scan.contracts.find((c) => c.instrument_token === 5001);
  const cheap = scan.contracts.find((c) => c.instrument_token === 5002);
  // Both setups are technically valid, and the cheap strike would fit the budget.
  assert.equal(top.technical_ok, true);
  assert.equal(cheap.technical_ok, true);
  assert.equal(top.affordability_ok, true);
  assert.equal(cheap.affordability_ok, true);
  assert.equal(top.risk_fit, false);
  assert.equal(cheap.risk_fit, true);
  // The top setup is skipped for the lower-premium strike that fits the budget.
  assert.equal(scan.selection.status, 'SELECTED');
  assert.equal(scan.selection.symbol, 'NIFTY2612224150CE');
  assert.equal(scan.selection.premium, 40);
  clearLiveState();
});

test('scanSide: unaffordable top setup is skipped for the largest affordable premium', async () => {
  await resetDb();
  clearLiveState();
  const now = new Date('2026-12-16T06:00:00.000Z');
  const contracts = await seedTwoCeContracts(now);
  const scan = await scanSide({
    side: 'CE', contracts, expiry: '2026-12-22', spot: 24000, capital: 7000,
    niftyAnalysis: SELECTION_NIFTY, now,
    riskLimits: selectionRiskLimits({ capital: 7000, max_capital_per_trade: 7000, risk_budget: 5000, risk_per_trade_pct: 10 }),
  });
  const top = scan.contracts.find((c) => c.instrument_token === 5001);
  const cheap = scan.contracts.find((c) => c.instrument_token === 5002);
  assert.equal(top.technical_ok, true);
  assert.equal(cheap.technical_ok, true);
  assert.equal(top.affordability_ok, false);
  assert.equal(cheap.affordability_ok, true);
  assert.equal(scan.selection.status, 'SELECTED');
  assert.equal(scan.selection.symbol, 'NIFTY2612224150CE');
  assert.equal(scan.selection.premium, 40);
  clearLiveState();
});

test('scanSide: anti-spike rule blocks buying near the high of an impulse candle', async () => {
  await resetDb();
  clearLiveState();
  const now = new Date('2026-12-16T06:00:00.000Z');
  const startTime = now.getTime() - 60 * 300_000;
  const candles = makeCandles({ count: 59, start: 42, step: 1, direction: 'up', startTime });
  const lastTs = new Date(startTime + 59 * 300_000).toISOString();
  // Wide impulse candle: range ~28.5 against an ATR near 4, close at the high.
  candles.push({ ts: lastTs, open: 101, high: 129, low: 100.5, close: 128.6, volume: 5000 });
  await insertOptionSeries(5001, candles);
  freshOptionQuote(5001, 128.7, 128.7, now);
  const scan = await scanSide({
    side: 'CE',
    contracts: [{ instrument_token: 5001, symbol: 'NIFTY2612224000CE', expiry: '2026-12-22', strike: 24000, option_type: 'CE', lot_size: 65 }],
    expiry: '2026-12-22', spot: 24000, capital: 20000,
    niftyAnalysis: SELECTION_NIFTY, now,
    riskLimits: selectionRiskLimits({ risk_budget: 5000 }),
  });
  const row = scan.contracts[0];
  assert.equal(row.entry_spike.spike, true);
  assert.equal(row.entry_spike.ok, false);
  assert.ok(row.entry_spike.range_atr_multiple >= 2);
  assert.ok(row.blockers.some((r) => /pullback/i.test(r)));
  assert.equal(row.execution_eligibility, 'FAIL');
  assert.equal(scan.selection.status, 'NO_ELIGIBLE_CONTRACT');
  assert.equal(scan.selection.symbol, null);
  clearLiveState();
});

test('Trailing-stop comparison: out-of-sample split, charges, small-sample rejection and persistence', async () => {
  await resetDb();
  const candles = makeCandles({ count: 200, start: 50, step: 1, direction: 'up', startTime: Date.UTC(2026, 11, 17, 3, 45) });
  for (const c of candles) {
    await query(
      `INSERT INTO candles (instrument_token, interval, ts, open, high, low, close, volume, source, is_complete)
       VALUES (5001,'FIVE_MINUTE',$1,$2,$3,$4,$5,$6,'angel_one',true)`,
      [c.ts, c.open, c.high, c.low, c.close, c.volume],
    );
  }
  await assert.rejects(() => runTrailingComparison({ timeframe: '5m' }), /option premium/);
  const result = await runTrailingComparison({ execution_instrument_token: 5001, timeframe: '5m', capital: 6500 });
  assert.equal(result.selection, null);
  assert.ok(result.results.length >= 6);
  assert.ok(result.out_of_sample_start > result.in_sample_end);
  assert.ok(result.execution.note.includes('no trailing configuration is selected', ) || result.note.toLowerCase().includes('no trailing configuration is selected'));
  for (const row of result.results) {
    assert.ok(row.run_id > 0);
    assert.ok(row.in_sample && row.out_of_sample && row.combined);
    assert.equal(row.sufficient_sample, row.status === 'EVALUATED');
    if (!row.sufficient_sample) assert.equal(row.status, 'REJECTED_SMALL_SAMPLE');
    assert.ok(row.by_volatility && row.by_volatility.out_of_sample);
  }
  const stored = await query(`SELECT count(*)::int AS count FROM backtest_runs WHERE strategy_key LIKE 'TRAILING_COMPARISON:%'`);
  assert.equal(stored.rows[0].count, result.results.length);
  const versions = await query(`SELECT count(*)::int AS count FROM strategy_versions`);
  assert.ok(versions.rows[0].count >= 3);
});

test('scanSide: premium-first ranking selects the higher-premium eligible contract', async () => {
  await resetDb();
  clearLiveState();
  const now = new Date('2026-12-16T06:00:00.000Z');
  const contracts = await seedTwoCeContracts(now);
  const scan = await scanSide({
    side: 'CE', contracts, expiry: '2026-12-22', spot: 24000, capital: 20000,
    niftyAnalysis: SELECTION_NIFTY, now,
    riskLimits: selectionRiskLimits(),
  });
  assert.equal(scan.selection.status, 'SELECTED');
  assert.equal(scan.selection.symbol, 'NIFTY2612224000CE');
  assert.equal(scan.selection.premium, 130);
  assert.equal(scan.contracts[0].instrument_token, 5001);
  clearLiveState();
});

test('scanSide: affordable contracts stay sorted by premium for the scanner fallback', async () => {
  await resetDb();
  clearLiveState();
  const now = new Date('2026-12-16T06:00:00.000Z');
  const contracts = await seedTwoCeContracts(now);
  const scan = await scanSide({
    side: 'CE', contracts, expiry: '2026-12-22', spot: 24000, capital: 20000,
    niftyAnalysis: SELECTION_NIFTY, now,
    riskLimits: selectionRiskLimits({ risk_budget: 600, risk_per_trade_pct: 6 }),
  });
  assert.equal(scan.selection.status, 'SELECTED');
  assert.equal(scan.selection.symbol, 'NIFTY2612224150CE');
  const affordable = scan.contracts.filter((contract) => contract.affordability?.status === 'PASS');
  assert.ok(affordable.length >= 2);
  assert.equal(affordable[0].instrument_token, 5001);
  assert.ok(Number(affordable[0].premium) >= Number(affordable[1].premium));
  clearLiveState();
});

test('Historical candles replace an incomplete live candle after a restart', async () => {
  await resetDb();
  const ts = new Date('2026-12-16T05:00:00.000Z');
  await query(
    `INSERT INTO candles (instrument_token, interval, ts, open, high, low, close, volume, source, is_complete, quality_status)
     VALUES (5001,'FIVE_MINUTE',$1,10,11,9,10,100,'live_ticks',false,'INCOMPLETE')`,
    [ts.toISOString()],
  );
  const { insertCandles } = await import('../src/services/market/candle.service.js');
  const result = await insertCandles(5001, 'FIVE_MINUTE', [
    { ts, open: 10.5, high: 12, low: 10, close: 11.5, volume: 200 },
  ], 'angel_one');
  assert.equal(result.inserted, 1);
  const row = (await query(
    `SELECT * FROM candles WHERE instrument_token = 5001 AND interval = 'FIVE_MINUTE' AND ts = $1`,
    [ts.toISOString()],
  )).rows[0];
  assert.equal(row.is_complete, true);
  assert.equal(Number(row.close), 11.5);
  assert.equal(row.source, 'angel_one');
});

test('PAPER and LIVE capital stay isolated across mode switches and live RMS failure', async () => {
  await resetDb();
  await query(`UPDATE app_settings SET value = to_jsonb(10440.20::numeric) WHERE key = 'trading_capital'`);

  // PAPER uses the paper ledger capital.
  const paperLimits = await computeRiskLimits('paper');
  assert.equal(paperLimits.capital, 10440.2);
  assert.equal(paperLimits.max_daily_loss, 1044.02);
  const paperPayload = await riskLimitsPayload('paper');
  assert.equal(paperPayload.max_daily_loss, 1044.02);

  // LIVE with RMS available uses the live balance.
  const rmsSnapshot = { configured: 15000, available: 15000, equity: 15000 };
  const liveState = await getRiskState('2026-12-17', 'live', { accountSnapshot: rmsSnapshot });
  assert.equal(liveState.limits.capital, 15000);
  assert.equal(liveState.limits.max_daily_loss, 1500);
  assert.equal(liveState.capital_source, 'angel_one_rms');

  // PAPER values are unchanged while LIVE is active.
  const paperState = await getRiskState('2026-12-17', 'paper');
  assert.equal(paperState.limits.capital, 10440.2);
  assert.equal(paperState.limits.max_daily_loss, 1044.02);

  // LIVE RMS failure never substitutes PAPER capital.
  const unavailable = await getRiskState('2026-12-17', 'live', { accountSnapshot: {} });
  assert.equal(unavailable.limits.capital, 0);
  assert.equal(unavailable.limits.max_daily_loss, 0);
  assert.equal(unavailable.capital_available, false);
  assert.equal(unavailable.capital_source, 'unavailable');
  const blockedGate = await evaluateEntryGate({ mode: 'live', now: new Date('2026-12-17T05:00:00.000Z') });
  assert.equal(blockedGate.allowed, false);
  assert.ok(blockedGate.checks.some((check) => check.key === 'live_capital' && check.status === 'FAIL'));

  // The stored live RMS value is the only allowed non-RMS live source.
  await query(`INSERT INTO app_settings (key, value) VALUES ('trading_capital_live', to_jsonb(15000::numeric))
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  const stored = await getRiskState('2026-12-17', 'live', { accountSnapshot: {} });
  assert.equal(stored.limits.capital, 15000);
  assert.equal(stored.limits.max_daily_loss, 1500);
  assert.equal(stored.capital_source, 'stored_live_rms');
  const livePayload = await riskLimitsPayload('live');
  assert.equal(livePayload.max_daily_loss, 1500);

  // A live loss below the live limit does not halt live or change paper state.
  await recordTradeClosed({ day: '2026-12-17', mode: 'live', netPnl: -1200 });
  const afterLive = await getRiskState('2026-12-17', 'live', { accountSnapshot: rmsSnapshot });
  assert.equal(afterLive.halted, false);
  assert.equal(afterLive.limits.max_daily_loss, 1500);
  const afterPaper = await getRiskState('2026-12-17', 'paper');
  assert.equal(Number(afterPaper.realised_pnl), 0);
  assert.equal(afterPaper.halted, false);
  const paperDaily = await computeDailyPnl({ day: '2026-12-17', mode: 'paper' });
  assert.equal(paperDaily.max_daily_loss, 1044.02);
  const liveDaily = await computeDailyPnl({ day: '2026-12-17', mode: 'live' });
  assert.equal(liveDaily.max_daily_loss, 1500);

  // A PAPER decision is not returned as the LIVE latest decision.
  await query(`INSERT INTO trade_decisions (ts, decision, mode, reasons)
    VALUES ($1,'BUY_CE','paper','[]'::jsonb)`, ['2026-12-17T05:00:00.000Z']);
  const paperExposure = await riskExposure('paper');
  const liveExposure = await riskExposure('live');
  assert.equal(paperExposure.mode, 'paper');
  assert.equal(paperExposure.limits.max_daily_loss, 1044.02);
  assert.equal(liveExposure.mode, 'live');
  assert.equal(liveExposure.limits.max_daily_loss, 1500);
  assert.equal(liveExposure.latest_decision, null);

  // Switching back to PAPER restores the PAPER loss limit.
  const paperAgain = await riskLimitsPayload('paper');
  assert.equal(paperAgain.capital, 10440.2);
  assert.equal(paperAgain.max_daily_loss, 1044.02);

  // A shared risk percentage change still applies to each mode's own capital.
  await updateRiskLimits({ max_daily_loss_pct: 5 }, 'test', 'paper');
  const paperFive = await riskLimitsPayload('paper');
  const liveFive = await riskLimitsPayload('live');
  assert.equal(paperFive.max_daily_loss, 522.01);
  assert.equal(liveFive.max_daily_loss, 750);
  await updateRiskLimits({ max_daily_loss_pct: 10 }, 'test', 'paper');

  // Live capital cannot be set manually and remains the RMS value.
  await assert.rejects(() => updateRiskLimits({ capital: 20000 }, 'test', 'live'), /RMS/);
  assert.equal((await riskLimitsPayload('live')).capital, 15000);
  assert.equal((await riskLimitsPayload('paper')).capital, 10440.2);

  // Performance intelligence uses the active mode capital.
  const paperPerf = await getPerformanceIntelligence({ mode: 'paper' });
  const livePerf = await getPerformanceIntelligence({ mode: 'live' });
  assert.equal(paperPerf.capital, 10440.2);
  assert.equal(livePerf.capital, 15000);
});
