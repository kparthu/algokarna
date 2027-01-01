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
  resolveStrategyRuntime, getStrategyStateView,
} = await import('../src/services/strategy/strategyVersion.service.js');
const { STRATEGY_ID, STRATEGY_NAME } = await import('../src/services/strategy/optionPremiumMomentum.service.js');
const { runCycle, clearScannerSnapshot } = await import('../src/services/agent/agent.service.js');
const { scanSide } = await import('../src/services/analysis/selection.service.js');
const { runBacktest } = await import('../src/services/backtest.service.js');
const { processTick, flushTickQueue, clearLiveState } = await import('../src/services/market/tick.service.js');
const { resetCache } = await import('../src/services/market/instrument.service.js');
const { config } = await import('../src/config.js');

const SPOT_TOKEN = 99926000;
const CE_TOKEN = 5001;
const PE_TOKEN = 5002;
const CE_SYMBOL = 'NIFTY31DEC2624000CE';
const PE_SYMBOL = 'NIFTY31DEC2624000PE';
const EXPIRY = '2026-12-31';
const NOW = new Date('2026-12-16T05:31:00.000Z');
const INT = 5 * 60_000;
const LAST = new Date('2026-12-16T05:25:00.000Z').getTime();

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
            ($2,'NSE','NSE-FO',$3,'NIFTY','OPTIDX',$5,24000,'CE',65),
            ($4,'NSE','NSE-FO',$6,'NIFTY','OPTIDX',$5,24000,'PE',65)`,
    [SPOT_TOKEN, CE_TOKEN, CE_SYMBOL, PE_TOKEN, EXPIRY, PE_SYMBOL],
  );
  await query(`INSERT INTO expiries (underlying, expiry, is_current) VALUES ('NIFTY', $1, true)`, [EXPIRY]);
}

function makeSeries(count, start, step, { lastTs = LAST, ending } = {}) {
  const first = lastTs - (count - 1) * INT;
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const close = ending == null ? start + i * step : ending - (count - 1 - i) * step;
    const open = i === 0 ? close : out[i - 1].close;
    out.push({
      ts: new Date(first + i * INT).toISOString(),
      open, high: Math.max(open, close) + 0.2, low: Math.min(open, close) - 0.2, close,
      volume: 50000, is_complete: true,
    });
  }
  return out;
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

async function replaceMarket({ niftyStart, niftyStep, ceStart, ceStep, peStart, peStep, lastTs = LAST }) {
  await query(`DELETE FROM candles`);
  // NIFTY underlying candles are deliberately unrelated to the option premium series.
  await insertCandles(SPOT_TOKEN, makeSeries(60, niftyStart, niftyStep, { lastTs }));
  await insertCandles(CE_TOKEN, makeSeries(60, ceStart, ceStep, { lastTs }));
  await insertCandles(PE_TOKEN, makeSeries(60, peStart, peStep, { lastTs }));
}

async function setMode(mode) {
  await query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('mode', to_jsonb($1::text), now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [mode],
  );
}

async function injectQuotes(now, ceAsk, peAsk) {
  const iso = now.toISOString();
  processTick({
    instrumentToken: SPOT_TOKEN, ltp: 24100, bid: 24099.5, ask: 24100.5, volume: 100000, openInterest: null,
    exchangeTimestamp: iso, receivedTimestamp: iso, source: 'test',
  });
  for (const [token, ask] of [[CE_TOKEN, ceAsk], [PE_TOKEN, peAsk]]) {
    processTick({
      instrumentToken: token, ltp: ask, bid: ask - 0.1, ask, volume: 60000, openInterest: 120000,
      exchangeTimestamp: iso, receivedTimestamp: iso, source: 'test',
    });
  }
  await flushTickQueue();
}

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
      [id, CE_SYMBOL, ts, exitTime, gross, net, outcome === 'W' ? 'TARGET' : outcome === 'L' ? 'STOP_LOSS' : 'MANUAL_EXIT'],
    );
  }
}

function decisionFingerprint(row) {
  const risk = row.risk_calculation ?? {};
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
    max_risk: row.max_risk == null ? null : Number(row.max_risk),
    status: row.status,
    strategy_id: row.strategy_id,
    strategy_version_id: Number(row.strategy_version_id),
    reasons: row.reasons ?? [],
    risk_allowed: risk.allowed ?? null,
    plan: risk.plan ?? null,
    risk_strategy_id: risk.strategy_id ?? null,
    risk_strategy_name: risk.strategy_name ?? null,
    risk_strategy_conditions: risk.strategy_conditions ?? null,
  };
}

const state = {};

test.before(async () => {
  await resetDb();
  await ensureStrategyState();
  const baseline = await one(`SELECT * FROM trading_strategy_versions WHERE status = 'active'`);
  assert.equal(baseline.strategy_id, 'baseline');
  state.baselineId = Number(baseline.id);

  // Versions default to the baseline strategy type, and unknown types are rejected.
  const defaultDraft = await createStrategyVersion({ name: 'Default type draft', actor: 'tester' });
  assert.equal(defaultDraft.strategy_id, 'baseline');
  await assert.rejects(
    () => createStrategyVersion({ name: 'Unknown type', strategy_id: 'made_up', actor: 'tester' }),
    (error) => error.status === 422 && /Unknown strategy_id/.test(error.message),
  );

  // New strategy version: quality gate lowered to 0 only so the test can isolate
  // the strategy conditions. Risk, affordability, sizing and execution gates stay active.
  const v = await createStrategyVersion({
    name: 'Option Premium Momentum shared',
    description: 'Additional strategy: CE and PE premium momentum.',
    strategy_id: STRATEGY_ID,
    definition: { entry: { quality_min_score: 0, macd_all_positive: true } },
    actor: 'tester',
  });
  assert.equal(v.strategy_id, STRATEGY_ID);
  assert.equal(v.strategy_name, STRATEGY_NAME);
  assert.equal(v.version, 'v3');
  await assignPaperCandidate(v.id, 'tester', 'PAPER test.');
  await seedPassingValidation(v.id);
  const promoted = await promoteStrategyVersion(v.id, {
    actor: 'owner', approvalPhrase: `PROMOTE ${v.version}`, reason: 'PAPER validation passed.',
  });
  assert.equal(promoted.promoted.strategy_id, STRATEGY_ID);
  assert.equal(promoted.state.active_version_id, v.id);
  assert.equal(promoted.state.paper_version_id, null);
  state.version = promoted.promoted;
  const view = await getStrategyStateView();
  assert.equal(view.active.strategy_id, STRATEGY_ID);
  assert.ok(view.strategy_types.some((s) => s.id === STRATEGY_ID));
  assert.ok(view.strategy_types.some((s) => s.id === 'baseline'));

  // Remove synthetic validation history.
  await query(`DELETE FROM shadow_momentum_guard`);
  await query(`DELETE FROM trade_journal`);
  await query(`DELETE FROM trade_decisions`);
  await query(`DELETE FROM risk_state`);
  await query(`DELETE FROM daily_performance`);
  await query(`DELETE FROM risk_calculations`);

  resetCache();
  clearLiveState();
  clearScannerSnapshot();
  // NIFTY downtrend, CE premium uptrend, PE premium downtrend.
  await replaceMarket({ niftyStart: 24100, niftyStep: -10, ceStart: 50, ceStep: 1, peStart: 110, peStep: -1 });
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

test('new strategy is a shared active version type; PAPER and LIVE resolve the same implementation and make the same CE decision using CE premium candles only', async () => {
  const previousLiveEnabled = config.liveTradingEnabled;
  config.liveTradingEnabled = true;
  try {
    const now = NOW;
    const paperStrategy = await resolveStrategyRuntime('paper');
    const liveStrategy = await resolveStrategyRuntime('live');
    assert.equal(paperStrategy.strategy_id, STRATEGY_ID);
    assert.equal(liveStrategy.strategy_id, STRATEGY_ID);
    assert.equal(paperStrategy.version_id, liveStrategy.version_id);
    assert.equal(paperStrategy.version_id, state.version.id);
    assert.equal(paperStrategy.scope, 'active');
    assert.equal(liveStrategy.scope, 'active');
    assert.equal(liveStrategy.definition_hash, paperStrategy.definition_hash);

    await injectQuotes(now, 108, 51);
    const paper = await runModeCycle('paper', now);
    const live = await runModeCycle('live', now);

    assert.equal(paper.signal.final_decision, 'BUY_CE',
      `paper reasons: ${paper.signal.reasons.join(' | ')} | ce blockers: ${JSON.stringify(paper.scanner.contracts?.CE?.contracts?.[0]?.blockers)}`);
    assert.equal(live.signal.final_decision, 'BUY_CE', `live reasons: ${live.signal.reasons.join(' | ')}`);
    assert.equal(paper.decision_status, 'proposed', `paper blocked: ${paper.reasons.join(' | ')}`);
    assert.equal(live.decision_status, 'proposed', `live blocked: ${live.reasons.join(' | ')}`);

    const paperFp = decisionFingerprint(paper.decision);
    const liveFp = decisionFingerprint(live.decision);
    assert.deepEqual(liveFp, paperFp, 'PAPER and LIVE must make the same strategy decision');
    assert.equal(paperFp.decision, 'BUY_CE');
    assert.equal(paperFp.strategy_id, STRATEGY_ID);
    assert.equal(paperFp.risk_strategy_id, STRATEGY_ID);
    assert.equal(paperFp.risk_strategy_name, STRATEGY_NAME);
    assert.equal(paperFp.strategy_version_id, state.version.id);
    assert.equal(paperFp.symbol, CE_SYMBOL);
    assert.equal(paperFp.entry_price, 108);
    assert.equal(paperFp.status, 'proposed');

    // NIFTY direction was bearish (falling NIFTY spot candles), yet CE is bought:
    // the new strategy does not use NIFTY direction for its signal.
    assert.equal(paper.signal.nifty_direction, 'bearish');
    assert.equal(paper.signal.strategy_id, STRATEGY_ID);
    assert.equal(paper.signal.strategy_name, STRATEGY_NAME);
    assert.equal(paper.signal.strategy_conditions.CE.eligible, true);

    // CE indicators come from the CE premium candles (last premium close 109, not NIFTY ~23510).
    const ceIndicators = paperFp.risk_strategy_conditions.CE.indicators;
    assert.equal(ceIndicators.last_close, 109);
    assert.ok(ceIndicators.supertrend_10_3 < 109);
    assert.ok(ceIndicators.vwap < 109);
    assert.ok(ceIndicators.bb_middle_20 < 109);
    assert.ok(ceIndicators.macd > 1);
    assert.ok(ceIndicators.macd > ceIndicators.macd_signal);
    assert.ok(ceIndicators.macd_histogram > 0);
    assert.deepEqual(paperFp.risk_strategy_conditions.CE.conditions, {
      close_above_supertrend: true,
      close_above_vwap: true,
      close_above_bb_middle: true,
      macd_above_one: true,
      macd_above_signal: true,
      macd_histogram_above_zero: true,
    });
    // PE premium was falling, so PE side is rejected by the strategy conditions.
    assert.equal(paperFp.risk_strategy_conditions.PE.eligible, false);
    assert.equal(paperFp.risk_strategy_conditions.PE.eligible, false);

    // Decision engine identifies the strategy in scanner output and history rows.
    assert.equal(paper.scanner.strategy.strategy_id, STRATEGY_ID);
    assert.equal(paper.scanner.strategy.strategy_name, STRATEGY_NAME);
    assert.equal(live.scanner.strategy.strategy_id, STRATEGY_ID);
    const rows = await many(`SELECT mode, strategy_id, status FROM trade_decisions WHERE id = ANY($1::bigint[])`, [[paper.decision.id, live.decision.id]]);
    assert.deepEqual(rows.map((r) => r.strategy_id), [STRATEGY_ID, STRATEGY_ID]);
    assert.deepEqual(rows.map((r) => r.mode).sort(), ['live', 'paper']);
    assert.equal((await one(`SELECT count(*)::int AS c FROM orders`)).c, 0, 'execute=false places no order');

    // PAPER-only shadow row, never LIVE.
    const shadow = await many(`SELECT mode, decision_id FROM shadow_momentum_guard`);
    assert.equal(shadow.length, 1);
    assert.equal(shadow[0].mode, 'paper');
    assert.equal(Number(shadow[0].decision_id), Number(paper.decision.id));
  } finally {
    config.liveTradingEnabled = previousLiveEnabled;
  }
});

test('PE buys on the same bullish premium conditions (not inverted) and ignores the bullish NIFTY direction', async () => {
  const previousLiveEnabled = config.liveTradingEnabled;
  config.liveTradingEnabled = true;
  try {
    const now = new Date('2026-12-16T05:32:00.000Z');
    // NIFTY uptrend; CE premium falls; PE premium rises.
    await replaceMarket({ niftyStart: 23500, niftyStep: 10, ceStart: 110, ceStep: -1, peStart: 50, peStep: 1 });
    await injectQuotes(now, 51, 108);
    const paper = await runModeCycle('paper', now);
    const live = await runModeCycle('live', now);

    assert.equal(paper.signal.final_decision, 'BUY_PE',
      `paper reasons: ${paper.signal.reasons.join(' | ')} | pe blockers: ${JSON.stringify(paper.scanner.contracts?.PE?.contracts?.[0]?.blockers)}`);
    assert.equal(live.signal.final_decision, 'BUY_PE', `live reasons: ${live.signal.reasons.join(' | ')}`);
    assert.equal(paper.decision_status, 'proposed', `paper blocked: ${paper.reasons.join(' | ')}`);
    assert.equal(live.decision_status, 'proposed', `live blocked: ${live.reasons.join(' | ')}`);
    assert.equal(paper.signal.nifty_direction, 'bullish');

    const paperFp = decisionFingerprint(paper.decision);
    const liveFp = decisionFingerprint(live.decision);
    assert.deepEqual(liveFp, paperFp);
    assert.equal(paperFp.decision, 'BUY_PE');
    assert.equal(paperFp.symbol, PE_SYMBOL);
    assert.equal(paperFp.strategy_id, STRATEGY_ID);
    assert.equal(paperFp.entry_price, 108);

    // PE uses all four bullish premium conditions, same as CE, on PE premium candles.
    const peIndicators = paperFp.risk_strategy_conditions.PE.indicators;
    assert.equal(peIndicators.last_close, 109);
    assert.ok(peIndicators.last_close > peIndicators.supertrend_10_3);
    assert.ok(peIndicators.last_close > peIndicators.vwap);
    assert.ok(peIndicators.last_close > peIndicators.bb_middle_20);
    assert.ok(peIndicators.macd > 1);
    assert.ok(peIndicators.macd > peIndicators.macd_signal);
    assert.ok(peIndicators.macd_histogram > 0);
    assert.deepEqual(paperFp.risk_strategy_conditions.PE.conditions, {
      close_above_supertrend: true,
      close_above_vwap: true,
      close_above_bb_middle: true,
      macd_above_one: true,
      macd_above_signal: true,
      macd_histogram_above_zero: true,
    });
    assert.equal(paperFp.risk_strategy_conditions.CE.eligible, false);
    assert.equal((await one(`SELECT count(*)::int AS c FROM orders`)).c, 0);
  } finally {
    config.liveTradingEnabled = previousLiveEnabled;
  }
});

test('live path rejects a signal when a premium condition fails: no entry, strategy logged', async () => {
  const previousLiveEnabled = config.liveTradingEnabled;
  config.liveTradingEnabled = true;
  try {
    const now = new Date('2026-12-16T05:33:00.000Z');
    // Both premiums rise gently: close above Supertrend/VWAP/BB middle, but MACD line stays below +1.
    await replaceMarket({ niftyStart: 23500, niftyStep: 10, ceStart: 100, ceStep: 0.05, peStart: 100, peStep: 0.05 });
    await injectQuotes(now, 104, 104);
    const paper = await runModeCycle('paper', now);
    const live = await runModeCycle('live', now);

    assert.equal(paper.signal.final_decision, 'NO_TRADE');
    assert.equal(live.signal.final_decision, 'NO_TRADE');
    assert.equal(paper.decision.decision, 'NO_TRADE');
    assert.equal(live.decision.decision, 'NO_TRADE');
    assert.equal(paper.decision_status, 'blocked');
    assert.equal(live.decision_status, 'blocked');
    assert.equal(paper.decision.strategy_id, STRATEGY_ID);
    assert.equal(live.decision.strategy_id, STRATEGY_ID);
    for (const result of [paper, live]) {
      const risk = result.decision.risk_calculation;
      assert.equal(risk.strategy_id, STRATEGY_ID);
      for (const side of ['CE', 'PE']) {
        assert.equal(risk.strategy_conditions[side].eligible, false);
        const scanRow = result.scanner.contracts[side].contracts[0];
        assert.equal(scanRow.premium_momentum_strategy.conditions.macd_above_one, false);
      }
    }
    assert.equal((await one(`SELECT count(*)::int AS c FROM orders`)).c, 0);
  } finally {
    config.liveTradingEnabled = previousLiveEnabled;
  }
});

test('stale and incomplete option premium candles are rejected in the selection and cycle path', async () => {
  const now = new Date('2026-12-16T05:34:00.000Z');
  // Stale: valid rising CE premium series whose last candle is 20 minutes old.
  const staleLast = LAST - 20 * 60_000;
  await replaceMarket({ niftyStart: 23500, niftyStep: 10, ceStart: 50, ceStep: 1, peStart: 110, peStep: -1, lastTs: staleLast });
  await injectQuotes(now, 108, 51);
  const paper = await runModeCycle('paper', now);
  assert.equal(paper.signal.final_decision, 'NO_TRADE');
  assert.equal(paper.decision.decision, 'NO_TRADE');
  assert.equal(paper.decision.strategy_id, STRATEGY_ID);
  const ceDetail = paper.scanner.contracts.CE.contracts[0].premium_momentum_strategy;
  assert.equal(ceDetail.data_status, 'STALE_CANDLE');
  assert.equal(ceDetail.signal, false);
  assert.match(ceDetail.reason, /stale/i);
  // CE selection is also rejected by the strategy blocker, not selected.
  const ceScan = paper.scanner.contracts.CE;
  assert.notEqual(ceScan.selection.status, 'SELECTED');

  // Incomplete: pass a list that contains a candle flagged is_complete=false through scanSide.
  const contracts = await many(`SELECT * FROM instruments WHERE option_type IS NOT NULL`);
  const freshRising = makeSeries(60, 50, 1, { lastTs: LAST });
  const incompleteSeries = freshRising.map((candle, i) => (i === freshRising.length - 1 ? { ...candle, is_complete: false } : candle));
  const fallbackQuote = { ltp: 108, bid: 107.9, ask: 108, volume: 60000, openInterest: 120000, exchangeTimestamp: now.toISOString() };
  const scan = await scanSide({
    side: 'CE',
    contracts,
    expiry: EXPIRY,
    spot: 24100,
    capital: 20000,
    niftyAnalysis: { direction: 'bullish' },
    now,
    strategyId: STRATEGY_ID,
    dataSource: {
      getCandles: () => incompleteSeries,
      getQuote: () => ({ quote: fallbackQuote, freshness: { status: 'FRESH', ageSeconds: 1 } }),
    },
  });
  assert.equal(scan.selection.status, 'NO_ELIGIBLE_CONTRACT');
  const ceRow = scan.contracts[0];
  assert.equal(ceRow.premium_momentum_strategy.data_status, 'INCOMPLETE_CANDLE');
  assert.equal(ceRow.premium_momentum_strategy.signal, false);
  assert.ok(ceRow.blockers.some((reason) => /incomplete/i.test(reason)));
});

test('new strategy does not bypass risk controls: an open position blocks the entry in both modes', async () => {
  const previousLiveEnabled = config.liveTradingEnabled;
  config.liveTradingEnabled = true;
  try {
    const now = new Date('2026-12-16T05:35:00.000Z');
    await replaceMarket({ niftyStart: 24100, niftyStep: -10, ceStart: 50, ceStep: 1, peStart: 110, peStep: -1 });
    await injectQuotes(now, 108, 51);
    // Open PAPER and LIVE positions separately, enforcing mode isolation.
    for (const mode of ['paper', 'live']) {
      await query(
        `INSERT INTO positions (mode, symbol, quantity, entry_price, status, opened_at)
         VALUES ($1, $2, 65, 100, 'OPEN', $3)`,
        [mode, CE_SYMBOL, now.toISOString()],
      );
    }
    const paper = await runModeCycle('paper', now);
    const live = await runModeCycle('live', now);

    for (const result of [paper, live]) {
      assert.equal(result.decision_status, 'blocked', 'risk gate must block the entry');
      assert.equal(result.decision.strategy_id, STRATEGY_ID);
      assert.equal(result.decision.risk_calculation.allowed, false);
      assert.equal(result.decision.risk_calculation.gate_allowed, false);
      assert.ok(result.reasons.length > 0, 'block reason must be recorded');
      assert.equal(result.execution, null);
    }
    // Mode-isolated decisions: one PAPER row, one LIVE row.
    const rows = await many(`SELECT mode, status, strategy_id FROM trade_decisions WHERE ts = $1 ORDER BY mode`, [now.toISOString()]);
    assert.deepEqual(rows.map((r) => r.mode), ['live', 'paper']);
    for (const row of rows) {
      assert.equal(row.status, 'blocked');
      assert.equal(row.strategy_id, STRATEGY_ID);
    }
    assert.equal((await one(`SELECT count(*)::int AS c FROM orders`)).c, 0, 'no order placed while blocked');
  } finally {
    config.liveTradingEnabled = previousLiveEnabled;
  }
});

test('backtest registry rejects the new strategy without option premium candles; existing strategy 1 still validates as before', async () => {
  await assert.rejects(
    () => runBacktest({ strategy_id: 4, start: '2026-12-01', end: '2026-12-16' }, 'tester'),
    (error) => error.status === 422 && /premium candles/i.test(error.message),
  );
  // Existing strategy validation errors are unchanged for an unknown id.
  await assert.rejects(
    () => runBacktest({ strategy_id: 99 }, 'tester'),
    (error) => error.status === 404 && /Strategy not found/.test(error.message),
  );
});
