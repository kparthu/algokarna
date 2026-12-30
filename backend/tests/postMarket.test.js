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

const { query, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const {
  runPostMarketAnalysis, getPostMarketReport, getPostMarketStatus, listPostMarketReports, auditTrades,
  savePostMarketBacktestResults,
} = await import('../src/services/analysis/postMarket.service.js');

const DAY = '2026-12-24';

async function resetDb() {
  await query(`TRUNCATE post_market_reports, users, sessions, app_settings, broker_credentials, broker_sessions, instruments, expiries,
    ticks, candles, option_chain_snapshots, indicator_snapshots, market_regimes, signals, trade_decisions, orders,
    positions, trade_executions, trade_journal, risk_limits, risk_state, daily_performance, ai_analyses,
    training_runs, model_versions, training_datasets, backtest_runs, backtest_trades, system_events, audit_logs,
    stop_modifications, risk_calculations, config_versions, strategy_versions, performance_snapshots, paper_cash_ledger_entries,
    local_notifications
    RESTART IDENTITY CASCADE`);
  await query(`INSERT INTO risk_limits (profile) VALUES ('default')`);
  await query(
    `INSERT INTO app_settings (key, value) VALUES
      ('trading_capital', to_jsonb(6500::numeric)),
      ('mode', to_jsonb('paper'::text)),
      ('live_armed', to_jsonb(false::boolean))`,
  );
  await query(`INSERT INTO instruments (instrument_token, exchange, segment, symbol, name, instrument_type, strike, option_type, lot_size)
               VALUES (99926000,'NSE','NSE-CM','NIFTY','NIFTY 50','INDEX',NULL,NULL,NULL),
                      (5001,'NSE','NSE-FO','NIFTY26122424000CE','NIFTY','OPTIDX',24000,'CE',65)`);
}

test.after(async () => {
  await closePool();
});

test('zero-trade day produces a stored report and works when the AI is unavailable', async () => {
  const previous = { url: config.ollamaUrl, timeout: config.ollamaTimeoutMs };
  config.ollamaUrl = 'http://127.0.0.1:1';
  config.ollamaTimeoutMs = 200;
  try {
    await resetDb();
    const beforeLimits = await one(`SELECT * FROM risk_limits WHERE profile = 'default'`);
    const report = await runPostMarketAnalysis({ day: DAY, mode: 'paper', actor: 'test', trigger: 'manual' });

    assert.equal(report.day, DAY);
    assert.equal(report.mode, 'paper');
    assert.equal(report.status, 'complete_no_trades');
    assert.equal(report.summary.total_trades, 0);
    assert.equal(report.summary.net_pnl, 0);
    assert.equal(report.ai_status, 'unavailable');
    assert.match(report.ai_error, /Ollama|timed out|unavailable/i);
    assert.ok(report.sections.a_trading_summary);
    assert.ok(report.sections.i_final_verdict);
    assert.equal(report.sections.source, 'deterministic');
    assert.equal(report.root_cause.primary_cause, 'NO_TRADES');
    assert.equal(report.audit.length, 0);
    assert.equal(report.policy.modifies_live_strategy, false);

    const status = await getPostMarketStatus({ day: DAY, mode: 'paper' });
    assert.equal(status.has_report, true);
    assert.equal(status.status, 'complete_no_trades');
    const loaded = await getPostMarketReport({ day: DAY, mode: 'paper' });
    assert.equal(loaded.id, report.id);
    const list = await listPostMarketReports('paper');
    assert.equal(list.length, 1);
    assert.equal(list[0].day, DAY);
    // The report must not change live configuration or strategy limits.
    const limits = await one(`SELECT * FROM risk_limits WHERE profile = 'default'`);
    assert.equal(Number(limits.max_trades_per_day), Number(beforeLimits.max_trades_per_day));
    assert.equal(Number(limits.risk_per_trade_pct), Number(beforeLimits.risk_per_trade_pct));
    assert.equal(Number(limits.stop_loss_pct), Number(beforeLimits.stop_loss_pct));
  } finally {
    config.ollamaUrl = previous.url;
    config.ollamaTimeoutMs = previous.timeout;
  }
});

test('post-market audit is grounded on trades and isolates PAPER from LIVE', async () => {
  const previous = { url: config.ollamaUrl, timeout: config.ollamaTimeoutMs };
  config.ollamaUrl = 'http://127.0.0.1:1';
  config.ollamaTimeoutMs = 200;
  try {
    await resetDb();
    // Stored NIFTY candles on the day: falling market.
    const base = Date.UTC(2026, 11, 24, 3, 45); // 09:15 IST
    for (let i = 0; i < 12; i += 1) {
      const close = 24000 - i * 12;
      await query(
        `INSERT INTO candles (instrument_token, interval, ts, open, high, low, close, volume, source, is_complete)
         VALUES (99926000,'FIVE_MINUTE',$1,$2,$3,$4,$5,1000,'test',true)`,
        [new Date(base + i * 5 * 60_000).toISOString(), close + 5, close + 8, close - 8, close],
      );
    }
    const entry = new Date(base + 60 * 60_000).toISOString(); // 10:15 IST (inside no-trade window)
    const exit = new Date(base + 120 * 60_000).toISOString();
    const decision = await query(
      `INSERT INTO trade_decisions (ts, decision, option_type, instrument_token, symbol, expiry, strike, entry_price, stop_loss,
                                    quantity, confidence, status, mode, reasons, data_quality, quality_score, market_condition)
       VALUES ($1,'BUY','CE',5001,'NIFTY26122424000CE','2026-12-24',24000,100,90,65,70,'executed','paper',
               '["test entry"]'::jsonb,'{"market_direction":"bearish","nifty_status":"OK"}'::jsonb,
               '{"total":70}'::jsonb,'{"condition":"SIDEWAYS"}'::jsonb) RETURNING id`,
      [entry],
    );
    const decisionId = decision.rows[0].id;
    const paperPos = await query(
      `INSERT INTO positions (decision_id, mode, instrument_token, symbol, option_type, expiry, strike, lot_size, quantity,
                              entry_price, stop_loss, status, exit_price, gross_pnl, charges, net_pnl, exit_reason, opened_at, closed_at)
       VALUES ($1,'paper',5001,'NIFTY26122424000CE','CE','2026-12-24',24000,65,65,100,90,'CLOSED',80,-1300,20,-1320,'STOP_LOSS',$2,$3) RETURNING id`,
      [decisionId, entry, exit],
    );
    await query(
      `INSERT INTO trade_journal (ts, mode, position_id, decision_id, symbol, option_type, quantity, entry_price, exit_price,
                                  high, gross_pnl, charges, net_pnl, outcome, entry_reason, exit_reason, entry_time, exit_time, features)
       VALUES ($1,'paper',$2,$3,'NIFTY26122424000CE','CE',65,100,80,101,-1300,20,-1320,'loss','test entry','STOP_LOSS',$4,$5,
               '{"stop_loss":90}'::jsonb)`,
      [exit, paperPos.rows[0].id, decisionId, entry, exit],
    );
    // LIVE trade on the same day with a profit. It must never enter the PAPER report.
    const livePos = await query(
      `INSERT INTO positions (mode, instrument_token, symbol, option_type, quantity, entry_price, stop_loss, status, exit_price, gross_pnl, charges, net_pnl, exit_reason, opened_at, closed_at)
       VALUES ('live',5001,'NIFTY26122424000PE','PE',65,100,90,'CLOSED',120,1300,20,1280,'TARGET',$1,$2) RETURNING id`,
      [entry, exit],
    );
    await query(
      `INSERT INTO trade_journal (ts, mode, position_id, symbol, option_type, quantity, entry_price, exit_price, gross_pnl, charges, net_pnl, outcome, exit_reason, entry_time, exit_time, features)
       VALUES ($1,'live',$2,'NIFTY26122424000PE','PE',65,100,120,1300,20,1280,'win','TARGET',$3,$4,'{"stop_loss":90}'::jsonb)`,
      [exit, livePos.rows[0].id, entry, exit],
    );

    const paper = await runPostMarketAnalysis({ day: DAY, mode: 'paper', actor: 'test' });
    assert.equal(paper.summary.total_trades, 1);
    assert.equal(paper.summary.net_pnl, -1320);
    assert.equal(paper.summary.losing_trades, 1);
    assert.equal(paper.summary.starting_capital, 6500);
    assert.equal(paper.summary.ending_capital, 6500 - 1320);
    assert.equal(paper.audit.length, 1);
    assert.equal(paper.audit[0].net_pnl, -1320);
    assert.equal(paper.audit[0].direction_aligned, false);
    assert.equal(paper.audit[0].classification, 'BAD ENTRY');
    assert.equal(paper.audit[0].preventable, true);
    assert.ok(paper.root_cause.evidence.length > 0);
    assert.ok(paper.root_cause.hypotheses.length > 0);
    assert.ok(paper.loss_prevention.length > 0);
    for (const item of paper.loss_prevention) {
      assert.ok(item.problem && item.evidence && item.proposed_change && item.expected_benefit && item.possible_downside && item.test_plan);
      assert.equal(item.auto_applied, false);
      assert.equal(item.requires_backtest, true);
    }
    // AI was not reachable: the deterministic report still has all sections A-I.
    for (const key of ['a_trading_summary', 'b_why_lost_money', 'c_trade_by_trade_analysis', 'd_ai_decision_quality', 'e_biggest_mistakes', 'f_loss_prevention_plan', 'g_strategy_improvements', 'h_tomorrows_precautions', 'i_final_verdict']) {
      assert.ok(paper.sections[key] != null, `missing section ${key}`);
    }

    const live = await runPostMarketAnalysis({ day: DAY, mode: 'live', actor: 'test' });
    assert.equal(live.summary.total_trades, 1);
    assert.equal(live.summary.net_pnl, 1280);
    assert.equal(live.summary.winning_trades, 1);
    assert.equal(live.audit[0].symbol, 'NIFTY26122424000PE');

    // Each report has only its own mode's records.
    const rows = await query(`SELECT day, mode, summary->>'net_pnl' AS net FROM post_market_reports ORDER BY mode`);
    assert.equal(rows.rowCount, 2);
    assert.equal(rows.rows[0].mode, 'live');
    assert.equal(Number(rows.rows[0].net), 1280);
    assert.equal(rows.rows[1].mode, 'paper');
    assert.equal(Number(rows.rows[1].net), -1320);

    // Re-running upserts the same (day, mode) report instead of duplicating.
    await runPostMarketAnalysis({ day: DAY, mode: 'paper', actor: 'test' });
    const count = await one(`SELECT count(*)::int AS count FROM post_market_reports WHERE day = $1 AND mode = 'paper'`, [DAY]);
    assert.equal(count.count, 1);
  } finally {
    config.ollamaUrl = previous.url;
    config.ollamaTimeoutMs = previous.timeout;
  }
});

test('post-market backtest results are stored read-only next to the report with per-recommendation pass/fail', async () => {
  await resetDb();
  const beforeLimits = await one(`SELECT * FROM risk_limits WHERE profile = 'default'`);
  const lossPrevention = [
    {
      key: 'STRATEGY_FAILURE',
      problem: 'The signal did not hold after a valid entry.',
      proposed_change: 'Test a market-condition filter (for example block entries in SIDEWAYS or SUDDEN_REVERSAL conditions) in backtesting.',
    },
    {
      key: 'BAD_EXIT',
      problem: 'The trailing-stop or exit timing may be too wide.',
      proposed_change: 'Compare a tighter trailing activation with the current setting in backtesting.',
    },
  ];
  const inserted = await query(
    `INSERT INTO post_market_reports (day, mode, status, loss_prevention)
     VALUES ($1, 'paper', 'complete_partial_data', $2::jsonb) RETURNING id, updated_at`,
    [DAY, JSON.stringify(lossPrevention)],
  );
  const baseline = { trades: 25, wins: 14, losses: 11, win_rate_pct: 56, net_pnl: 1546.41, max_drawdown: 2578.5, profit_factor: 1.39 };
  const scenarioResults = [
    { key: 'baseline', label: 'baseline', metrics: baseline, blocked: { condition: 0, quality: 0 } },
    { key: 'block SUDDEN_REVERSAL', label: 'block SUDDEN_REVERSAL', metrics: { ...baseline, trades: 26, wins: 13, net_pnl: 742.92, max_drawdown: 2571.22 }, blocked: { condition: 6, quality: 0 } },
    { key: 'block SUDDEN_REVERSAL + SIDEWAYS', label: 'block SUDDEN_REVERSAL + SIDEWAYS', metrics: { ...baseline, trades: 26, wins: 13, net_pnl: 742.92, max_drawdown: 2571.22 }, blocked: { condition: 6, quality: 0 } },
    { key: 'block SIDEWAYS', label: 'block SIDEWAYS', metrics: baseline, blocked: { condition: 0, quality: 0 } },
    { key: 'trail 15%', label: 'trail 15%', metrics: { ...baseline, net_pnl: 1549.47, max_drawdown: 2529.82 }, blocked: { condition: 0, quality: 0 } },
    { key: 'trail 20%', label: 'trail 20%', metrics: { ...baseline, net_pnl: 1426.17, max_drawdown: 2555.78 }, blocked: { condition: 0, quality: 0 } },
    { key: 'trail activation 8%', label: 'trail activation 8%', metrics: { ...baseline, trades: 27, wins: 16, net_pnl: 1236.44, max_drawdown: 2578.5 }, blocked: { condition: 0, quality: 0 } },
    { key: 'trail 15% + activation 8%', label: 'trail 15% + activation 8%', metrics: { ...baseline, trades: 27, wins: 16, net_pnl: 1239.5, max_drawdown: 2529.82 }, blocked: { condition: 0, quality: 0 } },
  ];

  const payload = await savePostMarketBacktestResults({
    day: DAY, mode: 'paper', actor: 'test', scenarioResults,
    meta: { replay_days: ['2026-12-24'], actual_paper_trades: 18, matched_paper_trades: 8 },
  });
  assert.equal(payload.read_only, true);
  assert.equal(payload.applied, false);
  assert.equal(payload.approval_required, true);
  assert.equal(payload.baseline.net_pnl, 1546.41);
  assert.equal(payload.recommendations.length, 2);
  const [condition, trailing] = payload.recommendations;
  assert.equal(condition.status, 'FAILED');
  assert.equal(condition.passed, false);
  assert.equal(condition.primary_scenario, 'block SUDDEN_REVERSAL + SIDEWAYS');
  assert.ok(condition.failure_reasons.some((reason) => /Out-of-sample trades 0/.test(reason)));
  assert.ok(condition.failure_reasons.some((reason) => /Net P&L did not improve/.test(reason)));
  assert.equal(trailing.status, 'FAILED');
  assert.equal(trailing.primary_scenario, 'trail 15%');
  assert.ok(trailing.failure_reasons.some((reason) => /Out-of-sample trades 0/.test(reason)));
  assert.equal(trailing.variants.length, 4);
  for (const item of payload.recommendations) {
    assert.equal(item.auto_applied, false);
    assert.equal(item.requires_user_approval, true);
  }

  const loaded = await getPostMarketReport({ day: DAY, mode: 'paper' });
  assert.equal(loaded.backtest_results.recommendations.length, 2);
  assert.equal(loaded.backtest_results.read_only, true);
  const row = await one(`SELECT updated_at FROM post_market_reports WHERE id = $1`, [inserted.rows[0].id]);
  assert.equal(new Date(row.updated_at).getTime(), new Date(inserted.rows[0].updated_at).getTime());
  const afterLimits = await one(`SELECT * FROM risk_limits WHERE profile = 'default'`);
  assert.equal(Number(afterLimits.max_trades_per_day), Number(beforeLimits.max_trades_per_day));
  assert.equal(Number(afterLimits.risk_per_trade_pct), Number(beforeLimits.risk_per_trade_pct));
});

test('rule violations are detected from stored trade timing and stop-loss', () => {
  const audit = auditTrades({
    decisions: [],
    spotCandles: [],
    optionCandles: [],
    riskLimits: { quality_min_score: 55 },
    journal: [{
      id: 1, position_id: 1, decision_id: null, symbol: 'X', option_type: 'CE', quantity: 65,
      entry_price: 100, exit_price: 80, high: 100, net_pnl: -1300, charges: 10, stop_loss: null,
      entry_time: '2026-12-24T06:35:00.000Z', // 12:05 IST
      exit_time: '2026-12-24T06:50:00.000Z', exit_reason: 'MANUAL_EXIT', features: {},
    }, {
      id: 2, position_id: 2, decision_id: null, symbol: 'Y', option_type: 'CE', quantity: 65,
      entry_price: 100, exit_price: 80, high: 100, net_pnl: -1300, charges: 10, stop_loss: 90,
      entry_time: '2026-12-24T04:00:00.000Z', // 09:30 IST, before no-trade time 10:00
      exit_time: '2026-12-24T04:30:00.000Z', exit_reason: 'MANUAL_EXIT', features: {},
    }],
  });
  assert.equal(audit[0].classification, 'RULE VIOLATION');
  assert.ok(audit[0].rule_violations.some((v) => /stop-loss/i.test(v)));
  assert.equal(audit[1].classification, 'RULE VIOLATION');
  assert.ok(audit[1].rule_violations.some((v) => /no-trade/i.test(v)));
});
