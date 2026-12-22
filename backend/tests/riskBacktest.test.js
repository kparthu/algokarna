import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPositionPlan } from '../src/services/risk.service.js';
import { computeBacktestMetrics } from '../src/services/backtest.service.js';
import { chronologicalSplit, FEATURE_NAMES } from '../src/services/training.service.js';
import { estimateOptionCharges, roundTripCharges } from '../src/lib/charges.js';

const limits = {
  capital: 6500,
  max_capital_per_trade: 6500,
  max_daily_loss: 650,
  stop_loss_pct: 20,
  target_pct: 40,
  trailing_stop_pct: 15,
  trail_activation_pct: 20,
};

test('Position plan sizes one lot, sets stop, target, trailing activation and risk', () => {
  const plan = buildPositionPlan({ limits, entryPremium: 90, lotSize: 65, mode: 'paper' });
  assert.equal(plan.ok, true);
  assert.equal(plan.lots, 1);
  assert.equal(plan.quantity, 65);
  assert.equal(plan.stop_loss, 72);
  assert.equal(plan.target, 126);
  assert.equal(plan.trail_activation, 108);
  assert.ok(plan.max_risk > (90 - 72) * 65);
  assert.ok(plan.estimated_charges > 0);
  assert.ok(plan.required_capital <= 6500);
});

test('Position plan refuses when one lot exceeds capital or per-trade cap', () => {
  const tooExpensive = buildPositionPlan({ limits, entryPremium: 200, lotSize: 65, mode: 'paper' });
  assert.equal(tooExpensive.ok, false);
  assert.match(tooExpensive.reason, /One lot needs/);
});

test('Dynamic lot sizing uses the largest whole-lot quantity that fits cash and risk', () => {
  const dynamicBase = {
    capital: 10000,
    max_capital_per_trade: 10000,
    stop_loss_pct: 10,
    target_pct: 40,
    trailing_stop_pct: 25,
    trail_activation_pct: 20,
    trailing_mode: 'ratchet',
    slippage_pct: 0.25,
  };

  // Cash alone can buy many lots; the plan is not fixed to one or two lots.
  const cashRich = buildPositionPlan({
    limits: { ...dynamicBase, risk_budget: 10000, risk_per_trade_pct: 100 },
    entryPremium: 20,
    lotSize: 65,
    mode: 'paper',
  });
  assert.equal(cashRich.ok, true);
  assert.equal(cashRich.lots, 7);
  assert.equal(cashRich.quantity, 455);

  // With ₹55.15 premium, a 9% risk budget allows 2 lots.
  const ninePct = buildPositionPlan({
    limits: { ...dynamicBase, risk_budget: 900, risk_per_trade_pct: 9 },
    entryPremium: 55.15,
    lotSize: 65,
    mode: 'paper',
  });
  assert.equal(ninePct.ok, true);
  assert.equal(ninePct.lots, 2);
  assert.equal(ninePct.quantity, 130);
  assert.ok(ninePct.max_risk <= 900);

  // A 7% risk budget allows only 1 lot for the same trade.
  const sevenPct = buildPositionPlan({
    limits: { ...dynamicBase, risk_budget: 700, risk_per_trade_pct: 7 },
    entryPremium: 55.15,
    lotSize: 65,
    mode: 'paper',
  });
  assert.equal(sevenPct.ok, true);
  assert.equal(sevenPct.lots, 1);
  assert.equal(sevenPct.quantity, 65);
  assert.ok(sevenPct.max_risk <= 700);

  // The per-trade cap limits lots even when cash and risk budget allow more.
  const capped = buildPositionPlan({
    limits: { ...dynamicBase, max_capital_per_trade: 4000, risk_budget: 900, risk_per_trade_pct: 9 },
    entryPremium: 55.15,
    lotSize: 65,
    mode: 'paper',
  });
  assert.equal(capped.ok, true);
  assert.equal(capped.lots, 1);
  assert.equal(capped.quantity, 65);
  assert.ok(capped.required_capital <= 4000);
});

test('Backtest metrics cover all required report fields and are reproducible', () => {
  const trades = [
    { net_pnl: 100, charges: 5 },
    { net_pnl: -50, charges: 5 },
    { net_pnl: 200, charges: 5 },
    { net_pnl: -100, charges: 5 },
    { net_pnl: -50, charges: 5 },
  ];
  const first = computeBacktestMetrics(trades, 6500);
  const second = computeBacktestMetrics(trades, 6500);
  assert.deepEqual(first, second);
  assert.equal(first.trades, 5);
  assert.equal(first.winning_trades, 2);
  assert.equal(first.losing_trades, 3);
  assert.equal(first.win_rate, 0.4);
  assert.equal(first.net_pnl, 100);
  assert.equal(first.profit_factor, 1.5);
  assert.equal(first.max_drawdown, 150);
  assert.equal(first.consecutive_losses, 2);
  assert.equal(first.expectancy, 20);
  assert.equal(first.avg_win, 150);
  assert.equal(first.avg_loss, -66.67);
  assert.equal(first.gross_profit, 300);
  assert.ok('charges' in first && 'avg_win' in first && 'avg_loss' in first);
});

test('Chronological split preserves time order and prevents leakage', () => {
  const samples = Array.from({ length: 20 }, (_, i) => ({
    exit_time: new Date(Date.UTC(2026, 0, 1) + i * 3600_000).toISOString(),
    label: i % 2,
    featureVector: new Array(FEATURE_NAMES.length).fill(i),
  }));
  const splits = chronologicalSplit(samples);
  assert.equal(splits.train.length, 12);
  assert.equal(splits.validation.length, 4);
  assert.equal(splits.test.length, 4);
  const trainMax = Math.max(...splits.train.map((s) => new Date(s.exit_time).getTime()));
  const valMin = Math.min(...splits.validation.map((s) => new Date(s.exit_time).getTime()));
  const valMax = Math.max(...splits.validation.map((s) => new Date(s.exit_time).getTime()));
  const testMin = Math.min(...splits.test.map((s) => new Date(s.exit_time).getTime()));
  assert.ok(trainMax < valMin && valMax < testMin);
});

test('Round-trip charges are the sum of buy and sell charges', () => {
  const entry = 100;
  const exit = 120;
  const qty = 65;
  const expected = estimateOptionCharges({ premium: entry, quantity: qty, side: 'BUY' }) +
    estimateOptionCharges({ premium: exit, quantity: qty, side: 'SELL' });
  assert.equal(roundTripCharges({ entryPremium: entry, exitPremium: exit, quantity: qty }), Math.round(expected * 100) / 100);
});
