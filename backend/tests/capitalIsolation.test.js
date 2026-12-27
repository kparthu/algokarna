import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeRiskLimitsForCapital, resolveOpeningCapital, buildPositionPlan, remainingDailyLossBudget,
} from '../src/services/risk.service.js';

const PROFILE = {
  max_capital_per_trade_pct: 100,
  max_daily_loss_pct: 10,
  risk_per_trade_pct: 6,
  max_trades_per_day: 2,
  max_consecutive_losses: 2,
  stop_loss_pct: 20,
  target_pct: 40,
  trailing_stop_pct: 15,
  trail_activation_pct: 20,
  trailing_mode: 'ratchet',
};

test('Regression: PAPER capital loss limit is recalculated for LIVE, then restored on PAPER', () => {
  const paper = computeRiskLimitsForCapital(10440.20, PROFILE, 2, { capitalSource: 'paper_ledger' });
  assert.equal(paper.capital, 10440.2);
  assert.equal(paper.max_daily_loss, 1044.02);
  assert.equal(paper.risk_budget, 626.41);
  assert.equal(paper.capital_available, true);

  // Switch to LIVE with a different capital.
  const live = computeRiskLimitsForCapital(15000, PROFILE, 2, { capitalSource: 'angel_one_rms' });
  assert.equal(live.capital, 15000);
  assert.equal(live.max_daily_loss, 1500, 'LIVE loss limit must use LIVE capital, not the PAPER value');
  assert.notEqual(live.max_daily_loss, paper.max_daily_loss);
  assert.equal(live.risk_budget, 900);
  assert.equal(live.max_capital_per_trade, 15000);

  // Switch back to PAPER. The PAPER limit returns exactly.
  const back = computeRiskLimitsForCapital(10440.20, PROFILE, 2, { capitalSource: 'paper_ledger' });
  assert.equal(back.max_daily_loss, 1044.02);
  assert.equal(back.risk_budget, 626.41);
});

test('Repeated switches never leak one mode capital into the other', () => {
  const capitals = { paper: 10440.20, live: 15000 };
  const expected = { paper: 1044.02, live: 1500 };
  for (let i = 0; i < 5; i += 1) {
    for (const mode of ['paper', 'live']) {
      const limits = computeRiskLimitsForCapital(capitals[mode], PROFILE, 2, { capitalSource: mode });
      assert.equal(limits.max_daily_loss, expected[mode]);
      assert.equal(limits.max_daily_loss, Math.round((capitals[mode] * 10) / 100 * 100) / 100);
    }
  }
});

test('Risk percentages apply to the capital of the active mode only', () => {
  const lowRisk = { ...PROFILE, max_daily_loss_pct: 5, risk_per_trade_pct: 2 };
  const paper = computeRiskLimitsForCapital(10440.20, lowRisk, 2);
  const live = computeRiskLimitsForCapital(15000, lowRisk, 2);
  assert.equal(paper.max_daily_loss, 522.01);
  assert.equal(live.max_daily_loss, 750);
  assert.equal(paper.risk_budget, 208.8);
  assert.equal(live.risk_budget, 300);
});

test('LIVE capital source never falls back to PAPER capital', () => {
  // RMS available.
  const rms = resolveOpeningCapital('live', { configured: 15000 }, 12000, 10440.20);
  assert.deepEqual(rms, { capital: 15000, source: 'angel_one_rms' });

  // RMS failed: last live RMS value is the only allowed non-RMS source.
  const stored = resolveOpeningCapital('live', null, 15000, 10440.20);
  assert.deepEqual(stored, { capital: 15000, source: 'stored_live_rms' });

  // RMS failed and no stored live value: unavailable, never PAPER capital.
  const unavailable = resolveOpeningCapital('live', null, 0, 10440.20);
  assert.deepEqual(unavailable, { capital: 0, source: 'unavailable' });
  assert.notEqual(unavailable.capital, 10440.20);

  // PAPER keeps its own source.
  const paperLedger = resolveOpeningCapital('paper', { configured: 10440.20 }, 0, 6500);
  assert.deepEqual(paperLedger, { capital: 10440.20, source: 'paper_ledger' });
  const paperDefault = resolveOpeningCapital('paper', null, 0, 6500);
  assert.deepEqual(paperDefault, { capital: 6500, source: 'default_paper' });
});

test('Unavailable LIVE capital blocks sizing and the per-trade plan', () => {
  const unavailable = computeRiskLimitsForCapital(0, PROFILE, 2, { capitalSource: 'unavailable' });
  assert.equal(unavailable.capital, 0);
  assert.equal(unavailable.capital_available, false);
  assert.equal(unavailable.max_daily_loss, 0);
  assert.equal(unavailable.risk_budget, 0);

  const blocked = buildPositionPlan({ limits: unavailable, entryPremium: 25, lotSize: 65, mode: 'live' });
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason, /available|capital/i);

  const live = computeRiskLimitsForCapital(15000, PROFILE, 2, { capitalSource: 'angel_one_rms' });
  const plan = buildPositionPlan({ limits: live, entryPremium: 25, lotSize: 65, mode: 'live' });
  assert.equal(plan.ok, true);
  assert.equal(plan.mode, 'live');
  assert.ok(plan.max_risk <= live.risk_budget);
});

test('Remaining daily loss budget uses the active mode limit', () => {
  const paper = computeRiskLimitsForCapital(10440.20, PROFILE, 2);
  const live = computeRiskLimitsForCapital(15000, PROFILE, 2);
  assert.equal(remainingDailyLossBudget({ max_daily_loss: paper.max_daily_loss, day_pnl: -100 }), 944.02);
  assert.equal(remainingDailyLossBudget({ max_daily_loss: live.max_daily_loss, day_pnl: -100 }), 1400);
});
