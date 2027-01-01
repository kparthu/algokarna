import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDefaultStrategyDefinition, validateStrategyDefinition, hashStrategyDefinition, canonicalJson,
  applyStrategyToLimits, selectionOverridesFromDefinition, resolvePositionExitLimits,
  exitConfigForStrategy, STRATEGY_SCHEMA_VERSION, PROMOTION_CRITERIA,
} from '../src/services/strategy/strategyVersion.service.js';
import { evaluateMomentumGuardRule } from '../src/services/strategy/momentumGuardRule.service.js';
import { evaluateEntryGateOutcome } from '../src/services/strategy/strategyEntry.service.js';
import { closePool } from '../src/db.js';

test.after(async () => {
  await closePool();
});

const PROFILE = {
  max_daily_loss_pct: 10,
  risk_per_trade_pct: 6,
  max_trades_per_day: 5,
  stop_loss_pct: 10,
  target_pct: 40,
  trailing_mode: 'ratchet',
  trailing_stop_pct: 25,
  trail_activation_pct: 10,
  breakeven_activation_pct: 8,
  quality_min_score: 55,
  entry_spike_atr_multiple: 2,
  entry_spike_pullback_pct: 3,
  trailing_vol_multiplier: 2,
  stop_atr_multiplier: 1.5,
  stop_atr_max_pct: 20,
  max_holding_minutes: 240,
  eod_exit_time: '15:05',
  allow_reentry_after_stop: true,
  reentry_cooldown_minutes: 3,
  slippage_pct: 0.25,
};

function baseDefinition(overrides = {}) {
  const base = buildDefaultStrategyDefinition({ profile: PROFILE });
  return validateStrategyDefinition({
    ...base,
    ...overrides,
    entry: { ...base.entry, ...(overrides.entry ?? {}) },
    selection: { ...base.selection, ...(overrides.selection ?? {}) },
    exit: { ...base.exit, ...(overrides.exit ?? {}) },
  });
}

test('default definition is valid, has a deterministic hash and keeps risk percentages out of the strategy', () => {
  const definition = baseDefinition();
  assert.equal(definition.schema_version, STRATEGY_SCHEMA_VERSION);
  assert.equal(definition.entry.momentum_guard.enabled, false);
  assert.equal(definition.entry.quality_min_score, 55);
  assert.equal(definition.entry.confirmation_candle, false);
  assert.equal(definition.entry.macd_all_positive, false);
  assert.equal(definition.exit.stop_loss_pct, 10);
  const hashA = hashStrategyDefinition(definition);
  const hashB = hashStrategyDefinition(JSON.parse(JSON.stringify(definition)));
  assert.equal(hashA, hashB);
  assert.equal(hashA.length, 64);
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
  // A different ordering of keys still hashes the same.
  const reordered = { exit: definition.exit, selection: definition.selection, entry: definition.entry, schema_version: 1 };
  assert.equal(hashStrategyDefinition(reordered), hashA);
  // Enabling the guard changes the hash.
  const guarded = baseDefinition({ entry: { momentum_guard: { enabled: true, threshold_pct: 5, scope: 'all' } } });
  assert.notEqual(hashStrategyDefinition(guarded), hashA);
  // Risk percentages are not strategy fields.
  const text = JSON.stringify(definition);
  for (const forbidden of ['max_daily_loss', 'risk_per_trade', 'max_trades_per_day', 'max_consecutive_losses']) {
    assert.equal(text.includes(forbidden), false, `${forbidden} must stay in the shared risk profile`);
  }
});

test('definition validation rejects unknown fields, partial definitions and invalid values', () => {
  const valid = baseDefinition();
  assert.throws(() => validateStrategyDefinition({ ...valid, extra_field: 1 }), /unknown field/i);
  assert.throws(() => validateStrategyDefinition({ ...valid, entry: { ...valid.entry, unknown_entry: 1 } }), /unknown field/i);
  assert.throws(() => validateStrategyDefinition({ schema_version: 1, entry: valid.entry }), /selection must be an object/i);
  assert.throws(() => validateStrategyDefinition({ ...valid, schema_version: 2 }), /schema_version/i);
  assert.throws(() => validateStrategyDefinition({ ...valid, entry: { ...valid.entry, quality_min_score: 101 } }), /between 0 and 100/i);
  assert.throws(() => validateStrategyDefinition({ ...valid, entry: { ...valid.entry, require_positive_momentum: 'yes' } }), /true or false/i);
  assert.throws(() => validateStrategyDefinition({ ...valid, entry: { ...valid.entry, macd_all_positive: 'yes' } }), /true or false/i);
  const legacyEntry = { ...valid.entry };
  delete legacyEntry.macd_all_positive;
  assert.equal(validateStrategyDefinition({ ...valid, entry: legacyEntry }).entry.macd_all_positive, false);
  assert.throws(() => validateStrategyDefinition({ ...valid, exit: { ...valid.exit, trailing_mode: 'magic' } }), /one of/i);
  assert.throws(() => validateStrategyDefinition({ ...valid, exit: { ...valid.exit, eod_exit_time: '25:99' } }), /valid time/i);
  assert.throws(() => validateStrategyDefinition({ ...valid, exit: { ...valid.exit, stop_loss_pct: 0 } }), /between 0.5 and 50/i);
  assert.throws(() => validateStrategyDefinition({ ...valid, entry: { ...valid.entry, momentum_guard: { enabled: true, threshold_pct: 5 } } }), /scope/i);
  assert.throws(() => validateStrategyDefinition({ ...valid, entry: { ...valid.entry, momentum_guard: { enabled: 'true', threshold_pct: 5, scope: 'all' } } }), /true or false/i);
  assert.throws(() => validateStrategyDefinition({ ...valid, selection: { ...valid.selection, min_abs_delta: 0.9, max_abs_delta: 0.2 } }), /min_abs_delta cannot exceed/i);
  const cleaned = validateStrategyDefinition({ ...valid, exit: { ...valid.exit, max_holding_minutes: 240.9 } });
  assert.equal(cleaned.exit.max_holding_minutes, 240);
});

test('strategy overlay replaces strategy-owned parameters but keeps risk budgets and percentages', () => {
  const baseLimits = {
    capital: 6500, max_daily_loss_pct: 10, risk_per_trade_pct: 6, max_daily_loss: 650, risk_budget: 390,
    max_trades_per_day: 5, max_consecutive_losses: 5, stop_loss_pct: 20, target_pct: 30, quality_min_score: 50,
    trailing_mode: 'fixed_pct', trailing_stop_pct: 15, trail_activation_pct: 10, slippage_pct: 0.1,
  };
  const definition = baseDefinition({
    entry: { quality_min_score: 62, momentum_guard: { enabled: true, threshold_pct: 4.5, scope: 'reentry_after_stop' } },
    exit: { stop_loss_pct: 12, target_pct: 35, trailing_mode: 'volatility', trailing_stop_pct: 22 },
  });
  const effective = applyStrategyToLimits(baseLimits, definition);
  assert.equal(effective.stop_loss_pct, 12);
  assert.equal(effective.target_pct, 35);
  assert.equal(effective.trailing_mode, 'volatility');
  assert.equal(effective.trailing_stop_pct, 22);
  assert.equal(effective.quality_min_score, 62);
  assert.equal(effective.max_daily_loss_pct, 10);
  assert.equal(effective.risk_per_trade_pct, 6);
  assert.equal(effective.max_daily_loss, 650);
  assert.equal(effective.risk_budget, 390);
  assert.equal(effective.max_trades_per_day, 5);
  assert.equal(effective.max_consecutive_losses, 5);
  // Original limits object is not mutated.
  assert.equal(baseLimits.stop_loss_pct, 20);
});

test('selection filters and exit config snapshots map from the strategy definition', () => {
  const definition = baseDefinition({
    selection: { max_spread_pct: 1.25, min_abs_delta: 0.3, max_otm_pct: 2.5 },
    exit: { stop_loss_pct: 13, target_pct: 33 },
  });
  const overrides = selectionOverridesFromDefinition(definition);
  assert.equal(overrides.maxSpreadPct, 1.25);
  assert.equal(overrides.minAbsDelta, 0.3);
  assert.equal(overrides.maxOtmPct, 2.5);
  assert.equal(overrides.minVolume, definition.selection.min_volume);
  assert.equal(overrides.minOpenInterest, definition.selection.min_open_interest);

  const strategy = { version_id: 7, version: 'v7', definition_hash: 'abc', definition };
  const snapshot = exitConfigForStrategy(strategy);
  assert.equal(snapshot.exit.stop_loss_pct, 13);
  assert.equal(snapshot.version, 'v7');
  assert.equal(snapshot.definition_hash, 'abc');

  // An open position keeps its recorded exit configuration even when the live
  // strategy now has different exit settings.
  const laterLimits = applyStrategyToLimits({ stop_loss_pct: 20, target_pct: 40, trailing_mode: 'ratchet' }, baseDefinition({ exit: { stop_loss_pct: 8, target_pct: 25 } }));
  const position = { exit_config: snapshot };
  const effective = resolvePositionExitLimits(position, laterLimits);
  assert.equal(effective.stop_loss_pct, 13);
  assert.equal(effective.target_pct, 33);
  assert.equal(effective.trailing_mode, laterLimits.trailing_mode);
  assert.equal(laterLimits.stop_loss_pct, 8);
  // A position with no snapshot uses the current limits.
  assert.equal(resolvePositionExitLimits({}, laterLimits).stop_loss_pct, 8);
  // A flat (legacy) exit cfg object also works.
  assert.equal(resolvePositionExitLimits({ exit_config: { stop_loss_pct: 9 } }, laterLimits).stop_loss_pct, 9);
});

function guardSelection({ premium = 94, close = 100 } = {}) {
  return {
    status: 'SELECTED',
    symbol: 'NIFTY2612224000CE',
    instrument_token: 5001,
    option_type: 'CE',
    premium,
    analysis_contract: {
      symbol: 'NIFTY2612224000CE',
      instrument_token: 5001,
      option_type: 'CE',
      last_updated: '2026-12-29T04:34:35.000Z',
      freshness: 'FRESH',
      indicators: { last_close: close },
      analysis: {
        last_candle_at: '2026-12-29T04:25:00.000Z',
        quote_freshness: { status: 'FRESH' },
        option_momentum_pct: 10,
        indicators: { last_close: close },
      },
    },
  };
}

test('momentum guard is mode independent: PAPER and LIVE get identical guard decisions', () => {
  const now = '2026-12-29T04:34:36.573Z';
  const selection = guardSelection({ premium: 94, close: 100 }); // -6.00% divergence
  const paper = evaluateMomentumGuardRule({ mode: 'paper', now, selection, thresholdPct: 5, scope: 'all' });
  const live = evaluateMomentumGuardRule({ mode: 'live', now, selection, thresholdPct: 5, scope: 'all' });
  assert.equal(paper.would_block, true);
  assert.equal(live.would_block, true);
  assert.equal(paper.divergence_pct, -6);
  assert.equal(live.divergence_pct, -6);
  assert.equal(paper.reason, live.reason);
  const { mode: _pm, ...paperRest } = paper;
  const { mode: _lm, ...liveRest } = live;
  assert.deepEqual(paperRest, liveRest);

  // Re-entry scope: identical in both modes, blocked only after a stop-like exit.
  const paperReentry = evaluateMomentumGuardRule({ mode: 'paper', now, selection, thresholdPct: 5, scope: 'reentry_after_stop', lastExitReason: 'STOP_LOSS' });
  const liveReentry = evaluateMomentumGuardRule({ mode: 'live', now, selection, thresholdPct: 5, scope: 'reentry_after_stop', lastExitReason: 'STOP_LOSS' });
  assert.equal(paperReentry.would_block, true);
  assert.equal(liveReentry.would_block, true);
  assert.equal(paperReentry.reason, liveReentry.reason);
  const noStop = evaluateMomentumGuardRule({ mode: 'live', now, selection, thresholdPct: 5, scope: 'reentry_after_stop', lastExitReason: 'TARGET' });
  assert.equal(noStop.applicable, false);
  assert.equal(noStop.would_block, false);

  // Missing or stale data blocks in both modes.
  const stale = guardSelection();
  stale.analysis_contract.last_updated = '2026-12-29T04:30:00.000Z';
  const paperStale = evaluateMomentumGuardRule({ mode: 'paper', now, selection: stale, thresholdPct: 5, scope: 'all' });
  const liveStale = evaluateMomentumGuardRule({ mode: 'live', now, selection: stale, thresholdPct: 5, scope: 'all' });
  assert.equal(paperStale.would_block, true);
  assert.equal(liveStale.would_block, true);
  assert.equal(paperStale.data_status, 'STALE_QUOTE');
  assert.equal(paperStale.reason, liveStale.reason);

  // Normal entries are not blocked in either mode.
  const normal = guardSelection({ premium: 99, close: 100 });
  assert.equal(evaluateMomentumGuardRule({ mode: 'paper', now, selection: normal }).would_block, false);
  assert.equal(evaluateMomentumGuardRule({ mode: 'live', now, selection: normal }).would_block, false);
});

test('common entry gate produces identical decisions for PAPER and LIVE on identical inputs', () => {
  const common = {
    enabled: true,
    openPositions: 0,
    gateAllowed: true,
    gateReasons: [],
    planOk: true,
    planReason: null,
    qualityTotal: 70,
    minQuality: 60,
  };
  const allowedPaper = evaluateEntryGateOutcome({ ...common, mode: 'paper', liveAllowed: false });
  const allowedLive = evaluateEntryGateOutcome({ ...common, mode: 'live', liveAllowed: true });
  assert.equal(allowedPaper.allowed, true);
  assert.equal(allowedLive.allowed, true);
  assert.deepEqual(allowedPaper.reasons, allowedLive.reasons);
  assert.equal(allowedPaper.guard_blocked, allowedLive.guard_blocked);

  // Guard block: identical reasons and decision in both modes.
  const now = '2026-12-29T04:34:36.573Z';
  const selection = guardSelection({ premium: 94, close: 100 });
  const paperGuard = evaluateMomentumGuardRule({ mode: 'paper', now, selection, thresholdPct: 5, scope: 'all' });
  const liveGuard = evaluateMomentumGuardRule({ mode: 'live', now, selection, thresholdPct: 5, scope: 'all' });
  const blockedPaper = evaluateEntryGateOutcome({ ...common, mode: 'paper', liveAllowed: false, guard: paperGuard });
  const blockedLive = evaluateEntryGateOutcome({ ...common, mode: 'live', liveAllowed: true, guard: liveGuard });
  assert.equal(blockedPaper.allowed, false);
  assert.equal(blockedLive.allowed, false);
  assert.equal(blockedPaper.guard_blocked, true);
  assert.equal(blockedLive.guard_blocked, true);
  assert.deepEqual(blockedPaper.reasons, blockedLive.reasons);
  assert.match(blockedPaper.reasons.join(' '), /Momentum guard/);

  // Disabled guard: no guard object means no guard block; quality check is identical too.
  const lowQualityPaper = evaluateEntryGateOutcome({ ...common, mode: 'paper', liveAllowed: false, qualityTotal: 58 });
  const lowQualityLive = evaluateEntryGateOutcome({ ...common, mode: 'live', liveAllowed: true, qualityTotal: 58 });
  assert.equal(lowQualityPaper.allowed, false);
  assert.equal(lowQualityLive.allowed, false);
  assert.deepEqual(lowQualityPaper.reasons, lowQualityLive.reasons);
  // LIVE-only arming check is the only extra condition.
  const unarmedLive = evaluateEntryGateOutcome({ ...common, mode: 'live', liveAllowed: false });
  assert.equal(unarmedLive.allowed, false);
  assert.match(unarmedLive.reasons.join(' '), /Live execution is not armed/i);
});

test('promotion criteria are explicit and require a meaningful sample', () => {
  assert.ok(PROMOTION_CRITERIA.min_paper_sessions >= 60);
  assert.ok(PROMOTION_CRITERIA.min_completed_trades >= 20);
  assert.ok(PROMOTION_CRITERIA.min_profit_factor >= 1.1);
  assert.ok(PROMOTION_CRITERIA.max_consecutive_losses <= 5);
  assert.ok(PROMOTION_CRITERIA.max_drawdown_pct_of_capital <= 20);
  assert.ok(PROMOTION_CRITERIA.guard.min_flagged_completed >= 10);
  assert.ok(PROMOTION_CRITERIA.guard.max_false_block_share_pct <= 25);
});
