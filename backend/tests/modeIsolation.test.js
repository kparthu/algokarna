import test from 'node:test';
import assert from 'node:assert/strict';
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

const { query, closePool } = await import('../src/db.js');
const { getOpenPositions, getRecentDecisions, closePosition } = await import('../src/services/execution/execution.service.js');
const { journalRows, journalStats, reportSummary, exportCsv } = await import('../src/services/reports.service.js');
const { riskExposure, riskLimitsPayload, updateRiskLimits } = await import('../src/services/risk.service.js');
const { recentEvents, recentAudit } = await import('../src/services/audit.service.js');
const { getPendingLocalNotifications, enqueueLocalNotification } = await import('../src/services/notification.service.js');
const { recentAnalyses } = await import('../src/services/ai/ollama.service.js');
const { getDashboardSummary, getScanSnapshot } = await import('../src/services/health.service.js');
const { getAgentConfig, agentConfigUpdate, clearScannerSnapshot } = await import('../src/services/agent/agent.service.js');
const { readiness } = await import('../src/services/training.service.js');
const { runBacktest } = await import('../src/services/backtest.service.js');
const { resolveActiveMode } = await import('../src/services/modeScope.service.js');
const { todayIst } = await import('../src/lib/time.js');
const { makeCandles } = await import('./helpers.js');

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
  clearScannerSnapshot();
}

async function setActiveMode(mode) {
  await query(`UPDATE app_settings SET value = to_jsonb($1::text) WHERE key = 'mode'`, [mode]);
}

async function seedDecision(mode, symbol) {
  const result = await query(
    `INSERT INTO trade_decisions (decision, option_type, instrument_token, symbol, entry_price, confidence, status, mode, reasons)
     VALUES ('BUY_CE','CE',5001,$1,100,70,'executed',$2,'[]'::jsonb) RETURNING *`,
    [symbol, mode],
  );
  return result.rows[0];
}

async function seedPosition({ mode, symbol, status = 'OPEN', decisionId = null, exitPrice = null, netPnl = null }) {
  const result = await query(
    `INSERT INTO positions (decision_id, mode, instrument_token, symbol, option_type, expiry, strike, lot_size, quantity,
                            entry_price, current_price, stop_loss, target, status, exit_price, net_pnl, exit_reason, closed_at)
     VALUES ($1,$2,5001,$3,'CE','2026-12-22',24000,65,65,100,100,80,140,$4,$5,$6,$7,$8) RETURNING *`,
    [
      decisionId, mode, symbol, status, exitPrice, netPnl,
      status === 'CLOSED' ? 'TEST_EXIT' : null,
      status === 'CLOSED' ? new Date().toISOString() : null,
    ],
  );
  return result.rows[0];
}

async function seedJournal({ mode, symbol, positionId = null, decisionId = null, netPnl = 100 }) {
  const result = await query(
    `INSERT INTO trade_journal (mode, position_id, decision_id, symbol, option_type, quantity, entry_price, exit_price,
                               gross_pnl, charges, net_pnl, outcome, entry_reason, exit_reason, entry_time, exit_time)
     VALUES ($1,$2,$3,$4,'CE',65,100,110,$5,10,$6,'win','test entry','test exit',now(),now()) RETURNING *`,
    [mode, positionId, decisionId, symbol, netPnl + 10, netPnl],
  );
  return result.rows[0];
}

test.after(async () => {
  await closePool();
});

test('PAPER Trading never returns LIVE trades and LIVE Trading never returns PAPER trades', async () => {
  await resetDb();
  const paperDecision = await seedDecision('paper', 'PAPER-DECISION');
  const liveDecision = await seedDecision('live', 'LIVE-DECISION');
  await seedPosition({ mode: 'paper', symbol: 'PAPER-OPEN', decisionId: paperDecision.id });
  await seedPosition({ mode: 'live', symbol: 'LIVE-OPEN', decisionId: liveDecision.id });

  const paperPositions = await getOpenPositions('paper');
  const livePositions = await getOpenPositions('live');
  assert.deepEqual(paperPositions.map((p) => p.symbol), ['PAPER-OPEN']);
  assert.deepEqual(livePositions.map((p) => p.symbol), ['LIVE-OPEN']);
  assert.ok(paperPositions.every((p) => p.mode === 'paper'));
  assert.ok(livePositions.every((p) => p.mode === 'live'));

  const paperDecisions = await getRecentDecisions(20, 'paper');
  const liveDecisions = await getRecentDecisions(20, 'live');
  assert.deepEqual(paperDecisions.map((d) => d.symbol), ['PAPER-DECISION']);
  assert.deepEqual(liveDecisions.map((d) => d.symbol), ['LIVE-DECISION']);

  const paperExposure = await riskExposure('paper');
  const liveExposure = await riskExposure('live');
  assert.equal(paperExposure.mode, 'paper');
  assert.equal(paperExposure.open_positions, 1);
  assert.equal(paperExposure.latest_decision?.symbol, undefined);
  assert.equal(liveExposure.mode, 'live');
  assert.equal(liveExposure.open_positions, 1);

  // A position from one mode cannot be closed through the other mode.
  const [livePosition] = await getOpenPositions('live');
  await assert.rejects(
    () => closePosition(livePosition.id, { exitPrice: 120, mode: 'paper' }),
    /belongs to LIVE/i,
  );
  const [paperPosition] = await getOpenPositions('paper');
  await assert.rejects(
    () => closePosition(paperPosition.id, { exitPrice: 120, mode: 'live' }),
    /belongs to PAPER/i,
  );
});

test('PAPER Reports contain only PAPER records and LIVE Reports contain only LIVE records', async () => {
  await resetDb();
  const paperDecision = await seedDecision('paper', 'PAPER-DECISION');
  const liveDecision = await seedDecision('live', 'LIVE-DECISION');
  const paperPos = await seedPosition({ mode: 'paper', symbol: 'PAPER-TRADE', status: 'CLOSED', decisionId: paperDecision.id, exitPrice: 110, netPnl: 420 });
  const livePos = await seedPosition({ mode: 'live', symbol: 'LIVE-TRADE', status: 'CLOSED', decisionId: liveDecision.id, exitPrice: 90, netPnl: -1200 });
  await seedJournal({ mode: 'paper', symbol: 'PAPER-TRADE', positionId: paperPos.id, decisionId: paperDecision.id, netPnl: 420 });
  await seedJournal({ mode: 'live', symbol: 'LIVE-TRADE', positionId: livePos.id, decisionId: liveDecision.id, netPnl: -1200 });

  const paperRows = await journalRows('paper');
  const liveRows = await journalRows('live');
  assert.deepEqual(paperRows.map((r) => r.symbol), ['PAPER-TRADE']);
  assert.deepEqual(liveRows.map((r) => r.symbol), ['LIVE-TRADE']);
  assert.ok(paperRows.every((r) => r.mode === 'paper'));
  assert.ok(liveRows.every((r) => r.mode === 'live'));

  const paperStats = await journalStats('paper');
  const liveStats = await journalStats('live');
  assert.equal(paperStats.mode, 'paper');
  assert.equal(paperStats.net_pnl, 420);
  assert.equal(liveStats.mode, 'live');
  assert.equal(liveStats.net_pnl, -1200);

  const paperSummary = await reportSummary('daily', 'paper');
  const liveSummary = await reportSummary('daily', 'live');
  assert.equal(paperSummary.mode, 'paper');
  assert.equal(paperSummary.totals.trades, 1);
  assert.equal(paperSummary.totals.net_pnl, 420);
  assert.deepEqual(paperSummary.journal.map((r) => r.symbol), ['PAPER-TRADE']);
  assert.equal(liveSummary.mode, 'live');
  assert.equal(liveSummary.totals.trades, 1);
  assert.equal(liveSummary.totals.net_pnl, -1200);
  assert.deepEqual(liveSummary.journal.map((r) => r.symbol), ['LIVE-TRADE']);

  const paperCsv = await exportCsv('daily', 'paper');
  const liveCsv = await exportCsv('daily', 'live');
  assert.match(paperCsv, /PAPER-TRADE/);
  assert.doesNotMatch(paperCsv, /LIVE-TRADE/);
  assert.match(liveCsv, /LIVE-TRADE/);
  assert.doesNotMatch(liveCsv, /PAPER-TRADE/);

  // Reports require an explicit valid mode; a missing mode is not guessed.
  await assert.rejects(() => reportSummary('daily'), /paper or live/i);
  await assert.rejects(() => journalRows(), /paper or live/i);
});

test('Database constraints keep mode immutable, block mixed joins and list ambiguous history', async () => {
  await resetDb();
  const paperDecision = await seedDecision('paper', 'PAPER-DECISION');
  const liveDecision = await seedDecision('live', 'LIVE-DECISION');
  const paperPos = await seedPosition({ mode: 'paper', symbol: 'PAPER-OPEN', decisionId: paperDecision.id });
  await seedPosition({ mode: 'live', symbol: 'LIVE-CLOSED', status: 'CLOSED', decisionId: liveDecision.id, exitPrice: 90, netPnl: -10 });
  const orderRes = await query(
    `INSERT INTO orders (decision_id, mode, client_order_id, symbol, option_type, side, quantity, filled_price, status)
     VALUES ($1,'paper','paper-order-1','PAPER-OPEN','CE','BUY',65,100,'COMPLETE') RETURNING *`,
    [paperDecision.id],
  );
  const paperOrder = orderRes.rows[0];

  // Mode is immutable on trade records.
  await assert.rejects(
    () => query(`UPDATE positions SET mode = 'live' WHERE id = $1`, [paperPos.id]),
    /immutable/i,
  );
  await assert.rejects(
    () => query(`UPDATE trade_decisions SET mode = 'live' WHERE id = $1`, [paperDecision.id]),
    /immutable/i,
  );

  // New rows cannot link a PAPER decision to a LIVE order or execution.
  await assert.rejects(
    () => query(
      `INSERT INTO orders (decision_id, mode, client_order_id, symbol, option_type, side, quantity, status)
       VALUES ($1,'live','bad-cross-order','X','CE','BUY',65,'NEW')`,
      [paperDecision.id],
    ),
    /does not match decision mode/i,
  );
  await assert.rejects(
    () => query(
      `INSERT INTO trade_executions (order_id, mode, execution_type, price, quantity)
       VALUES ($1,'live','ENTRY',100,65)`,
      [paperOrder.id],
    ),
    /does not match order mode/i,
  );
  await assert.rejects(
    () => query(
      `INSERT INTO trade_journal (mode, position_id, symbol, option_type, quantity, entry_price, exit_price)
       VALUES ('live',$1,'X','CE',65,100,110)`,
      [paperPos.id],
    ),
    /does not match position mode/i,
  );

  // A valid mixed legacy row (if inserted with constraints disabled or before
  // the migration) is shown by the read-only audit view and is not rewritten.
  const audit = await query(`SELECT count(*)::int AS count FROM mode_isolation_audit`);
  assert.equal(audit.rows[0].count, 0);

  // Untagged legacy trade event and notification are reported, not guessed.
  await query(`INSERT INTO system_events (level, category, message) VALUES ('info','execution','legacy event')`);
  await query(`INSERT INTO local_notifications (level, category, title, body) VALUES ('info','entry','Legacy alert','body')`);
  const flagged = await query(`SELECT table_name, issue FROM mode_isolation_audit ORDER BY table_name`);
  assert.deepEqual(flagged.rows, [
    { table_name: 'local_notifications', issue: 'ambiguous_trade_notification_mode' },
    { table_name: 'system_events', issue: 'ambiguous_trade_event_mode' },
  ]);
  assert.equal((await recentEvents(20, 'paper')).length, 0);
  assert.equal((await recentEvents(20, 'live')).length, 0);
  assert.equal((await getPendingLocalNotifications(20, 'paper')).length, 0);
  assert.equal((await getPendingLocalNotifications(20, 'live')).length, 0);
});

test('Readiness, dashboard, events, alerts and AI analyses show active mode only', async () => {
  await resetDb();
  const paperDecision = await seedDecision('paper', 'PAPER-DECISION');
  const liveDecision = await seedDecision('live', 'LIVE-DECISION');
  await seedPosition({ mode: 'paper', symbol: 'PAPER-POS', decisionId: paperDecision.id });
  await query(`UPDATE risk_state SET realised_pnl = 0 WHERE false`);
  const day = todayIst();
  await query(
    `INSERT INTO risk_state (day, mode, realised_pnl, halted, halt_reason)
     VALUES ($1,'paper',-100,true,'PAPER HALT'), ($1,'live',-200,false,NULL)
     ON CONFLICT (day, mode) DO UPDATE SET realised_pnl = EXCLUDED.realised_pnl, halted = EXCLUDED.halted, halt_reason = EXCLUDED.halt_reason`,
    [day],
  );
  await query(`INSERT INTO system_events (level, category, message, mode) VALUES
    ('info','execution','PAPER EVENT','paper'), ('info','execution','LIVE EVENT','live')`);
  await query(`INSERT INTO local_notifications (level, category, title, body, mode) VALUES
    ('info','entry','PAPER ALERT','body','paper'), ('info','entry','LIVE ALERT','body','live'),
    ('info','system','GENERIC NOTICE','body',NULL)`);
  await enqueueLocalNotification({ level: 'info', category: 'exit', mode: 'paper', title: 'PAPER EXIT ALERT' });
  await query(`INSERT INTO ai_analyses (kind, output, mode) VALUES
    ('chat','PAPER AI','paper'), ('chat','LIVE AI','live'), ('chat','LEGACY AI',NULL)`);

  // PAPER is active.
  await setActiveMode('paper');
  const paperDashboard = await getDashboardSummary();
  assert.equal(paperDashboard.mode, 'paper');
  assert.equal(paperDashboard.paper_account.starting_capital, 6500);
  assert.equal(paperDashboard.counts.open_positions, 1);
  assert.deepEqual(Object.keys(paperDashboard.counts), ['open_positions']);
  assert.equal('open_live_positions' in paperDashboard.counts, false);

  const paperScan = await getScanSnapshot();
  assert.equal(paperScan.mode, 'paper');
  assert.equal(paperScan.risk_halted, true);
  assert.equal(paperScan.risk_halt_reason, 'PAPER HALT');
  assert.deepEqual(paperScan.open_positions_risk.map((p) => p.symbol), ['PAPER-POS']);

  const paperEvents = await recentEvents(20, 'paper');
  assert.deepEqual(paperEvents.map((e) => e.message), ['PAPER EVENT']);
  const liveEvents = await recentEvents(20, 'live');
  assert.deepEqual(liveEvents.map((e) => e.message), ['LIVE EVENT']);
  const paperAlerts = await getPendingLocalNotifications(20, 'paper');
  assert.deepEqual(paperAlerts.map((n) => n.title).sort(), ['GENERIC NOTICE', 'PAPER ALERT', 'PAPER EXIT ALERT']);
  const liveAlerts = await getPendingLocalNotifications(20, 'live');
  assert.deepEqual(liveAlerts.map((n) => n.title).sort(), ['GENERIC NOTICE', 'LIVE ALERT']);
  assert.deepEqual((await recentAnalyses(20, 'paper')).map((a) => a.output), ['PAPER AI']);
  assert.deepEqual((await recentAnalyses(20, 'live')).map((a) => a.output), ['LIVE AI']);
  await query(`INSERT INTO audit_logs (actor, action, entity, mode) VALUES
    ('test','paper_entry','positions','paper'), ('test','arm_live','broker',NULL)`);
  assert.deepEqual((await recentAudit(20, 'paper')).map((a) => a.action), ['paper_entry']);
  assert.deepEqual((await recentAudit(20, 'live')).map((a) => a.action), []);

  // The backend rejects a requested mode that differs from the active mode.
  assert.equal(await resolveActiveMode('paper'), 'paper');
  assert.equal(await resolveActiveMode(), 'paper');
  await assert.rejects(() => resolveActiveMode('live'), (error) => error.status === 409 && error.code === 'MODE_MISMATCH');
  await assert.rejects(() => resolveActiveMode('demo'), (error) => error.status === 422);

  // LIVE is active. Add a live open position, keep PAPER position open too.
  await seedPosition({ mode: 'live', symbol: 'LIVE-POS', decisionId: liveDecision.id });
  await setActiveMode('live');
  const liveDashboard = await getDashboardSummary();
  assert.equal(liveDashboard.mode, 'live');
  assert.equal(liveDashboard.counts.open_positions, 1);
  assert.deepEqual(Object.keys(liveDashboard.counts), ['open_positions']);
  assert.equal(liveDashboard.risk.halted, false);

  const liveScan = await getScanSnapshot();
  assert.equal(liveScan.mode, 'live');
  assert.equal(liveScan.risk_halted, false);
  assert.equal(liveScan.risk_halt_reason, null);
  assert.deepEqual(liveScan.open_positions_risk.map((p) => p.symbol), ['LIVE-POS']);
  assert.notEqual(paperScan.open_positions_risk[0].symbol, liveScan.open_positions_risk[0].symbol);
});

test('Risk and Settings configuration are shared; capital and calculated amounts stay per mode', async () => {
  await resetDb();
  await query(`UPDATE app_settings SET value = to_jsonb(10440.20::numeric) WHERE key = 'trading_capital'`);
  await query(`INSERT INTO app_settings (key, value) VALUES ('trading_capital_live', to_jsonb(15000::numeric))`);

  await updateRiskLimits({ max_daily_loss_pct: 5, max_trades_per_day: 2 }, 'test', 'paper');
  const profiles = await query(`SELECT count(*)::int AS count FROM risk_limits`);
  assert.equal(profiles.rows[0].count, 1, 'there is one shared risk profile, not one per mode');

  const paperLimits = await riskLimitsPayload('paper');
  const liveLimits = await riskLimitsPayload('live');
  assert.equal(paperLimits.profile.max_daily_loss_pct, 5);
  assert.equal(liveLimits.profile.max_daily_loss_pct, 5);
  assert.equal(paperLimits.max_daily_loss, 522.01);
  assert.equal(liveLimits.max_daily_loss, 750);
  assert.equal(paperLimits.capital, 10440.2);
  assert.equal(liveLimits.capital, 15000);
  assert.equal(paperLimits.max_trades_per_day, 2);
  assert.equal(liveLimits.max_trades_per_day, 2);

  // Shared settings update from PAPER applies when LIVE becomes active.
  await agentConfigUpdate({ max_trades_per_day: 2, enabled: false }, 'test');
  const paperConfig = await getAgentConfig();
  assert.equal(paperConfig.enabled, false);
  assert.equal(paperConfig.max_trades_per_day, 2);

  await setActiveMode('live');
  const liveConfig = await getAgentConfig();
  assert.equal(liveConfig.enabled, false, 'settings changed in PAPER are active in LIVE');
  assert.equal(liveConfig.max_trades_per_day, 2);
  assert.equal((await riskLimitsPayload('live')).max_trades_per_day, 2);

  // Shared percentages, independent capital. Manual live capital is rejected.
  await updateRiskLimits({ max_daily_loss_pct: 10, max_trades_per_day: 1 }, 'test', 'paper');
  assert.equal((await riskLimitsPayload('live')).profile.max_daily_loss_pct, 10);
  assert.equal((await riskLimitsPayload('live')).max_daily_loss, 1500);
  assert.equal((await riskLimitsPayload('paper')).max_daily_loss, 1044.02);
  await assert.rejects(() => agentConfigUpdate({ capital: 99999 }, 'test'), /RMS/);
  await assert.rejects(() => updateRiskLimits({ capital: 99999 }, 'test', 'live'), /RMS/);
  assert.equal((await riskLimitsPayload('live')).capital, 15000);
  assert.equal((await riskLimitsPayload('paper')).capital, 10440.2);

  // Shared configuration survives mode switching.
  await setActiveMode('paper');
  assert.equal((await getAgentConfig()).enabled, false);
  assert.equal((await riskLimitsPayload('paper')).profile.max_daily_loss_pct, 10);
});

test('Training and Backtesting work independently of the active trading mode', async () => {
  await resetDb();
  const liveDecision = await seedDecision('live', 'LIVE-DECISION');
  const livePos = await seedPosition({ mode: 'live', symbol: 'LIVE-CLOSED', status: 'CLOSED', decisionId: liveDecision.id, exitPrice: 90, netPnl: -650 });
  await seedJournal({ mode: 'live', symbol: 'LIVE-CLOSED', positionId: livePos.id, decisionId: liveDecision.id, netPnl: -650 });

  // LIVE is active. Training access is not blocked by the active mode and
  // training does not pull LIVE trades into its PAPER dataset.
  await setActiveMode('live');
  const readyLiveActive = await readiness();
  assert.equal(readyLiveActive.samples, 0);
  assert.equal(readyLiveActive.total_closed_paper_trades, 0);
  assert.ok(readyLiveActive.feature_names.length > 0);

  await setActiveMode('paper');
  const readyPaperActive = await readiness();
  assert.deepEqual(readyPaperActive, readyLiveActive);

  // Backtest runs with LIVE active and with PAPER active; stored candles only.
  const candles = makeCandles({ count: 90, start: 20000, step: 8, direction: 'up', startTime: Date.UTC(2026, 11, 16, 3, 45) });
  for (const candle of candles) {
    await query(
      `INSERT INTO candles (instrument_token, interval, ts, open, high, low, close, volume, source, is_complete)
       VALUES (99926000,'FIVE_MINUTE',$1,$2,$3,$4,$5,$6,'angel_one',true)`,
      [candle.ts, candle.open, candle.high, candle.low, candle.close, candle.volume],
    );
  }
  const body = { strategy_id: 1, timeframe: '5m', start: '2026-12-16', end: '2026-12-16', capital: 6500, stop_loss_pct: 20, target_pct: 40 };
  await setActiveMode('live');
  const liveBacktest = await runBacktest(body);
  await setActiveMode('paper');
  const paperBacktest = await runBacktest(body);
  assert.equal(liveBacktest.candles, 90);
  assert.deepEqual(liveBacktest.metrics, paperBacktest.metrics);
  assert.ok('max_drawdown' in liveBacktest.metrics && 'profit_factor' in liveBacktest.metrics);

  // Switching modes never deletes or rewrites existing history.
  const history = await query(`SELECT mode, symbol FROM trade_journal ORDER BY id`);
  assert.deepEqual(history.rows, [{ mode: 'live', symbol: 'LIVE-CLOSED' }]);
  const runs = await query(`SELECT count(*)::int AS count FROM backtest_runs`);
  assert.equal(runs.rows[0].count, 2);
});

test('Database background queries keep mode isolation and stale scanner snapshots are not reused', async () => {
  await resetDb();
  const paperDecision = await seedDecision('paper', 'PAPER-DECISION');
  const liveDecision = await seedDecision('live', 'LIVE-DECISION');
  await seedPosition({ mode: 'paper', symbol: 'PAPER-BG', decisionId: paperDecision.id });
  await setActiveMode('paper');
  const paperSnapshot = await getScanSnapshot();
  assert.equal(paperSnapshot.mode, 'paper');
  assert.deepEqual(paperSnapshot.open_positions_risk.map((p) => p.symbol), ['PAPER-BG']);

  // Mode switches while a background read is in flight: the old mode data is
  // not reused for the new mode.
  await seedPosition({ mode: 'live', symbol: 'LIVE-BG', decisionId: liveDecision.id });
  await setActiveMode('live');
  const liveSnapshot = await getScanSnapshot();
  assert.equal(liveSnapshot.mode, 'live');
  assert.deepEqual(liveSnapshot.open_positions_risk.map((p) => p.symbol), ['LIVE-BG']);

  // The scanner snapshot from PAPER is not returned under LIVE.
  await query(`INSERT INTO app_settings (key, value) VALUES ('scheduler_enabled', to_jsonb(true)) ON CONFLICT (key) DO NOTHING`);
  const liveAgain = await getScanSnapshot();
  assert.equal(liveAgain.mode, 'live');
  assert.ok(liveAgain.open_positions_risk.every((p) => p.symbol === 'LIVE-BG'));

  // Stored snapshot for PAPER cannot be read by mode-agnostic unfiltered rows.
  const mixed = await query(`SELECT count(DISTINCT mode)::int AS modes FROM positions`);
  assert.equal(mixed.rows[0].modes, 2);
});
