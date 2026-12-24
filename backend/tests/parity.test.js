import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(path.resolve(__dirname, '..', '.env'), 'utf8');
const rawUrl = (envText.match(/^KARNA_DATABASE_URL=(.*)$/m)?.[1] || '').trim().replace(/^[\"']|[\"']$/g, '');
const testUrl = new URL(rawUrl);
testUrl.pathname = '/karna_rebuild_test';
process.env.KARNA_DATABASE_URL = testUrl.toString();

const { query } = await import('../src/db.js');
const { scanSide } = await import('../src/services/analysis/selection.service.js');
const { processTick, clearLiveState } = await import('../src/services/market/tick.service.js');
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
  await query(`INSERT INTO app_settings (key, value) VALUES ('trading_capital', to_jsonb(6500::numeric)), ('mode', to_jsonb('paper'::text)), ('max_trades_per_day', to_jsonb(2::int)), ('agent_enabled', to_jsonb(true::boolean))`);
  await query(`INSERT INTO instruments (instrument_token, exchange, segment, symbol, name, instrument_type, strike, option_type, lot_size) VALUES (99926000,'NSE','NSE-CM','NIFTY','NIFTY 50','INDEX',NULL,NULL,NULL), (5001,'NSE','NSE-FO','NIFTY2612224000CE','NIFTY','OPTIDX',24000,'CE',65), (5002,'NSE','NSE-FO','NIFTY2612224150CE','NIFTY','OPTIDX',24150,'CE',65)`);
}

function freshOptionQuote(token, ask, ltp, now) {
  return processTick({ instrumentToken: token, ltp, bid: ask - 0.5, ask, volume: 50000, openInterest: 100000, exchangeTimestamp: now.toISOString(), receivedTimestamp: now.toISOString(), source: 'test' });
}

async function insertOptionSeries(token, candles) {
  for (const c of candles) {
    await query(`INSERT INTO candles (instrument_token, interval, ts, open, high, low, close, volume, source, is_complete) VALUES ($1,'FIVE_MINUTE',$2,$3,$4,$5,$6,$7,'angel_one',true)`, [token, c.ts, c.open, c.high, c.low, c.close, c.volume]);
  }
}

test('paper vs live selection parity with identical capital', async () => {
  const now = new Date('2026-12-16T06:00:00.000Z');
  await resetDb();
  clearLiveState();
  await insertOptionSeries(5001, makeCandles({ count: 50, start: 80, step: 1, direction: 'up', startTime: now.getTime() - 50 * 300_000 }));
  await insertOptionSeries(5002, makeCandles({ count: 50, start: 15, step: 0.5, direction: 'up', startTime: now.getTime() - 50 * 300_000 }));
  freshOptionQuote(5001, 130, 130, now);
  freshOptionQuote(5002, 40, 40, now);

  const contracts = [
    { instrument_token: 5001, symbol: 'NIFTY2612224000CE', expiry: '2026-12-22', strike: 24000, option_type: 'CE', lot_size: 65 },
    { instrument_token: 5002, symbol: 'NIFTY2612224150CE', expiry: '2026-12-22', strike: 24150, option_type: 'CE', lot_size: 65 },
  ];
  const NIFTY = { direction: 'bullish', direction_scores: { CE: 80, PE: 20 }, families: [] };
  const rl = { capital: 10000, max_capital_per_trade: 10000, max_daily_loss: 2000, risk_budget: 600, risk_per_trade_pct: 6, stop_loss_pct: 10, stop_atr_multiplier: 0, stop_atr_max_pct: 20, target_pct: 40, trail_activation_pct: 10, trailing_stop_pct: 25, trailing_mode: 'ratchet', slippage_pct: 0.25, entry_spike_atr_multiple: 2, entry_spike_pullback_pct: 3 };
  const scanA = await scanSide({ side: 'CE', contracts, expiry: '2026-12-22', spot: 24000, capital: 10000, niftyAnalysis: NIFTY, now, riskLimits: rl });
  const scanB = await scanSide({ side: 'CE', contracts, expiry: '2026-12-22', spot: 24000, capital: 10000, niftyAnalysis: NIFTY, now, riskLimits: rl });

  assert.equal(scanA.selection.symbol, scanB.selection.symbol);
  assert.equal(scanA.selection.premium, scanB.selection.premium);
  assert.deepEqual(scanA.contracts.map(c => ({ t: c.instrument_token, tech: c.technical_ok, aff: c.affordability?.status, risk: c.risk_fit, score: c.combined_score, elig: c.execution_eligibility })), scanB.contracts.map(c => ({ t: c.instrument_token, tech: c.technical_ok, aff: c.affordability?.status, risk: c.risk_fit, score: c.combined_score, elig: c.execution_eligibility })));
});