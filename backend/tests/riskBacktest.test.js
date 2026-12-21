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
