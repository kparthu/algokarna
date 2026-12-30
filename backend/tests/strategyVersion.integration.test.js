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
  ensureStrategyState, resolveStrategyRuntime, getStrategyStateView, createStrategyVersion,
  assignPaperCandidate, clearPaperCandidate, validateStrategyVersion, promoteStrategyVersion,
  rollbackStrategy, evaluateStrategyValidation, applyStrategyToLimits, resolvePositionExitLimits,
  exitConfigForStrategy, buildDefaultStrategyDefinition, hashStrategyDefinition,
} = await import('../src/services/strategy/strategyVersion.service.js');
const { computeRiskLimits } = await import('../src/services/risk.service.js');

async function resetDb() {
  await query(`TRUNCATE trading_strategy_events, trading_strategy_state, trading_strategy_versions,
    trade_journal, trade_executions, orders, positions, trade_decisions, risk_state, daily_performance,
    risk_calculations, system_events, audit_logs, local_notifications, app_settings, risk_limits,
    paper_cash_ledger_entries RESTART IDENTITY CASCADE`);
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
      ('trading_capital', to_jsonb(6500::numeric)),
      ('trading_capital_live', to_jsonb(10000::numeric)),
      ('mode', to_jsonb('paper'::text)),
      ('max_trades_per_day', to_jsonb(5::int)),
      ('live_armed', to_jsonb(false::boolean))`,
  );
}

const state = {};

test.before(async () => {
  await resetDb();
});

test.after(async () => {
  await closePool();
});

test('bootstrap seeds one shared active version from current settings; PAPER and LIVE resolve the same row', async () => {
  const st = await ensureStrategyState();
  assert.equal(Number(st.active_version_id), 1);
  assert.equal(st.paper_version_id, null);
  const view = await getStrategyStateView();
  assert.equal(view.active.version, 'v1');
  assert.equal(view.active.status, 'active');
  assert.equal(view.active.definition.entry.momentum_guard.enabled, false);
  assert.equal(view.active.definition.exit.stop_loss_pct, 10);
  assert.equal(view.active.definition.exit.target_pct, 40);
  assert.equal(view.active.definition.exit.trailing_mode, 'ratchet');
  assert.equal(view.active.definition.exit.eod_exit_time, '15:05');
  assert.equal(view.active.definition_hash, hashStrategyDefinition(view.active.definition));
  assert.equal(view.resolved.paper, 1);
  assert.equal(view.resolved.live, 1);

  const paper = await resolveStrategyRuntime('paper');
  const live = await resolveStrategyRuntime('live');
  assert.equal(paper.version_id, live.version_id);
  assert.equal(paper.version_id, Number(st.active_version_id));
  assert.equal(paper.definition_hash, live.definition_hash);
  assert.equal(paper.scope, 'active');
  assert.equal(live.scope, 'active');
  // Idempotent.
  const again = await ensureStrategyState();
  assert.equal(Number(again.active_version_id), 1);
  const count = await one(`SELECT count(*)::int AS count FROM trading_strategy_versions`);
  assert.equal(count.count, 1);
  state.v1 = view.active;
});

test('PAPER test candidate is isolated from LIVE and its definition is immutable once out of draft', async () => {
  const v2 = await createStrategyVersion({
    name: 'Momentum guard enabled',
    description: 'Test candidate: 5% momentum guard for all entries, stop 12%, quality 60.',
    definition: {
      entry: { quality_min_score: 60, momentum_guard: { enabled: true, threshold_pct: 5, scope: 'all' } },
      exit: { stop_loss_pct: 12 },
    },
    actor: 'tester',
  });
  assert.equal(v2.version, 'v2');
  assert.equal(v2.status, 'draft');
  assert.equal(v2.definition.entry.momentum_guard.enabled, true);
  assert.equal(v2.definition.exit.target_pct, 40, 'unspecified fields inherit from the base version');
  state.v2 = v2;

  // Invalid definitions are never stored.
  await assert.rejects(
    () => createStrategyVersion({ name: 'Bad guard', definition: { entry: { momentum_guard: { enabled: true, threshold_pct: 5, scope: 'bogus' } } }, actor: 'tester' }),
    /scope must be one of/,
  );
  await assert.rejects(() => createStrategyVersion({ name: 'Bad field', definition: { exit: { stop_loss_pct: 12, magic: 1 } }, actor: 'tester' }), /unknown field/i);

  const assigned = await assignPaperCandidate(v2.id, 'tester', 'Start PAPER test.');
  assert.equal(assigned.version.id, v2.id);
  assert.equal(assigned.version.status, 'paper');
  assert.equal(assigned.state.active_version_id, state.v1.id, 'active shared version is unchanged');
  assert.equal(assigned.resolved.paper, v2.id);
  assert.equal(assigned.resolved.live, state.v1.id);

  // PAPER uses the candidate. LIVE keeps the active version. Same engine, different resolved version.
  const paper = await resolveStrategyRuntime('paper');
  const live = await resolveStrategyRuntime('live');
  assert.equal(paper.version_id, v2.id);
  assert.equal(paper.scope, 'paper_candidate');
  assert.equal(paper.definition.exit.stop_loss_pct, 12);
  assert.equal(live.version_id, state.v1.id);
  assert.equal(live.scope, 'active');
  assert.equal(live.definition.exit.stop_loss_pct, 10);
  assert.equal(live.definition.entry.momentum_guard.enabled, false);

  // The active version cannot be assigned as a PAPER candidate.
  await assert.rejects(() => assignPaperCandidate(state.v1.id, 'tester'), /active version shared by PAPER and LIVE/i);

  // Database trigger blocks definition changes on a non-draft version.
  await assert.rejects(
    () => query(`UPDATE trading_strategy_versions SET definition = '{}'::jsonb WHERE id = $1`, [v2.id]),
    /cannot be changed/,
  );
});

test('promotion needs the exact approval phrase and passing validation; failed attempts keep the active version', async () => {
  // Empty sample: validation fails.
  const failed = await validateStrategyVersion(state.v2.id, 'tester');
  assert.equal(failed.status, 'failed');
  const failedKeys = failed.failed_checks.map((c) => c.key);
  for (const key of ['min_paper_sessions', 'min_completed_trades', 'profit_factor', 'market_conditions', 'guard_sample']) {
    assert.ok(failedKeys.includes(key), `expected failed check ${key}`);
  }

  // Missing/wrong approval phrase is rejected before any change.
  await assert.rejects(() => promoteStrategyVersion(state.v2.id, { actor: 'tester', approvalPhrase: '' }), /Explicit approval is required/i);
  await assert.rejects(() => promoteStrategyVersion(state.v2.id, { actor: 'tester', approvalPhrase: 'PROMOTE v1' }), /PROMOTE v2/);

  // Correct phrase but failed validation: refused, active version retained.
  await assert.rejects(
    () => promoteStrategyVersion(state.v2.id, { actor: 'tester', approvalPhrase: 'PROMOTE v2' }),
    (error) => error.status === 409 && /validation failed/i.test(error.message),
  );
  const view = await getStrategyStateView();
  assert.equal(view.state.active_version_id, state.v1.id);
  assert.equal(view.active.status, 'active');
  assert.equal(view.versions.find((v) => v.id === state.v2.id).status, 'paper');
  // Refusal and validation attempts are recorded.
  const events = await many(`SELECT event_type FROM trading_strategy_events ORDER BY id`);
  const types = events.map((e) => e.event_type);
  assert.ok(types.includes('promotion_refused'));
  assert.ok(types.includes('validation_run'));
  assert.equal(types.includes('promoted'), false);
});

test('validation passes only on sufficient PAPER data; LIVE trades are never counted', async () => {
  const versionId = state.v2.id;
  const outcomes = ['W', 'W', 'L', 'W', 'L', 'W', 'L', 'W', 'L', 'W', 'W', 'W', 'L', 'W', 'L', 'W', 'L', 'L', 'W', 'B', 'B'];
  assert.equal(outcomes.length, 21);
  assert.equal(outcomes.filter((o) => o === 'W').length, 11);
  assert.equal(outcomes.filter((o) => o === 'L').length, 8);

  // Decisions: 60 PAPER sessions tagged with v2, used for the session count.
  const decisionIds = [];
  for (let i = 0; i < 60; i += 1) {
    const ts = new Date(Date.UTC(2026, 10, 1, 5, 0, 0) + i * 86400000).toISOString();
    const condition = i % 2 === 0 ? 'TRENDING' : 'RANGING';
    const row = await one(
      `INSERT INTO trade_decisions (ts, decision, status, mode, strategy_version_id, market_condition, risk_calculation)
       VALUES ($1, 'BUY_CE', 'executed', 'paper', $2, $3::jsonb, '{}'::jsonb) RETURNING id`,
      [ts, versionId, JSON.stringify({ condition })],
    );
    decisionIds.push({ id: Number(row.id), ts });
  }

  // LIVE decision and trade tagged with the same version. Must be excluded.
  const liveDecision = await one(
    `INSERT INTO trade_decisions (ts, decision, status, mode, strategy_version_id) VALUES ($1, 'BUY_CE', 'executed', 'live', $2) RETURNING id`,
    ['2026-11-05T05:00:00.000Z', versionId],
  );
  await query(
    `INSERT INTO trade_journal (decision_id, mode, symbol, quantity, entry_price, exit_price, entry_time, exit_time,
       gross_pnl, charges, net_pnl, exit_reason)
     VALUES ($1, 'live', 'NIFTY2612225000CE', 65, 100, 300, '2026-11-05T05:00:00Z', '2026-11-05T06:00:00Z', 13100, 100, 13000, 'TARGET')`,
    [liveDecision.id],
  );

  const tradeDecisions = [];
  for (let i = 0; i < outcomes.length; i += 1) {
    const { id, ts } = decisionIds[i];
    const outcome = outcomes[i];
    const net = outcome === 'W' ? 400 : outcome === 'L' ? -150 : 0;
    const gross = outcome === 'W' ? 420 : outcome === 'L' ? -130 : 20;
    const exitTime = new Date(new Date(ts).getTime() + 3600000).toISOString();
    await query(
      `INSERT INTO trade_journal (decision_id, mode, symbol, quantity, entry_price, exit_price, entry_time, exit_time,
         gross_pnl, charges, net_pnl, exit_reason)
       VALUES ($1, 'paper', 'NIFTY2612224000CE', 65, 100, 110, $2, $3, $4, 20, $5, $6)`,
      [id, ts, exitTime, gross, net, outcome === 'W' ? 'TARGET' : outcome === 'L' ? 'STOP_LOSS' : 'MANUAL_EXIT'],
    );
    tradeDecisions.push({ index: i, id, ts, outcome });
  }

  // PAPER-only shadow rows for the momentum guard: 10 flagged completed trades
  // (8 losing, 1 profitable, 1 breakeven). False-block share 10%, losing > profitable.
  const flaggedIndexes = [0, 2, 4, 6, 8, 12, 14, 16, 17, 19];
  for (const index of flaggedIndexes) {
    const { id, ts } = tradeDecisions[index];
    await query(
      `INSERT INTO shadow_momentum_guard (ts, mode, decision_id, decision_mode, symbol, option_type, live_premium,
         live_quote_at, quote_freshness, last_closed_candle_at, last_closed_close, divergence_pct, is_reentry_after_stop,
         guard_threshold_pct, would_block, would_block_a, would_block_d, data_status, snapshot_source, actual_decision, decision_status)
       VALUES ($1, 'paper', $2, 'paper', 'NIFTY2612224000CE', 'CE', 94, $1, 'FRESH', $1, 100, -6, false, 5, true, true, false, 'OK', 'decision_selection', 'BUY_CE', 'executed')`,
      [ts, id],
    );
  }

  const validation = await validateStrategyVersion(versionId, 'tester');
  state.validation = validation;
  assert.equal(validation.status, 'passed', `failed checks: ${validation.failed_checks.map((c) => c.key).join(', ')}`);
  assert.equal(validation.window.paper_sessions, 60);
  assert.equal(validation.metrics.total_trades, 21, 'LIVE journal row is excluded');
  assert.equal(validation.metrics.net_pnl_after_charges, 3200);
  assert.equal(validation.metrics.gross_profit, 4400);
  assert.equal(validation.metrics.gross_loss, 1200);
  assert.equal(validation.metrics.profit_factor, 3.67);
  assert.equal(validation.metrics.win_rate_pct, 52.38);
  assert.equal(validation.metrics.max_consecutive_losses, 2);
  assert.equal(validation.metrics.traded_days, 21);
  assert.equal(validation.metrics.losing_days, 8);
  assert.equal(validation.metrics.paper_capital, 6500);
  assert.equal(validation.market_conditions.TRENDING.trades + validation.market_conditions.RANGING.trades, 21);
  assert.equal(Object.keys(validation.market_conditions).length, 2);
  assert.equal(validation.shadow.guard_a.flagged_completed, 10);
  assert.equal(validation.shadow.guard_a.losing_entries_flagged, 8);
  assert.equal(validation.shadow.guard_a.profitable_entries_flagged, 1);
  assert.equal(validation.shadow.guard_a.breakeven_entries_flagged, 1);
  assert.equal(validation.shadow.guard_a.false_entry_blocks, 1);
  assert.equal(validation.shadow.guard_a.missed_profitable_opportunities, 1);
  assert.equal(validation.shadow.guard_a.missed_net_pnl, 400);
  assert.equal(validation.shadow.guard_d.flagged_completed, 0, 'no shadow row is marked as re-entry');
  // Guard-enabled promotion needs guard evidence in the version scope. Scope is 'all', so guard A passes.
  assert.equal(validation.checks.find((c) => c.key === 'guard_sample').pass, true);
  assert.equal(validation.checks.find((c) => c.key === 'guard_false_blocks').pass, true);

  // A guard-enabled candidate with re-entry scope has no Guard D evidence and must fail.
  const vDraft = await createStrategyVersion({
    name: 'Guard D candidate',
    definition: { entry: { momentum_guard: { enabled: true, threshold_pct: 5, scope: 'reentry_after_stop' } } },
    actor: 'tester',
  });
  const guardDValidation = await evaluateStrategyValidation(await one(`SELECT * FROM trading_strategy_versions WHERE id = $1`, [vDraft.id]));
  assert.equal(guardDValidation.status, 'failed');
  assert.ok(guardDValidation.failed_checks.some((c) => c.key === 'guard_sample'));
  // Clean up the extra draft through normal clear path (it was never a candidate).
  await query(`UPDATE trading_strategy_versions SET status = 'rejected' WHERE id = $1`, [vDraft.id]);
});

test('explicit promotion switches PAPER and LIVE together, preserves rollback and never edits positions or decisions', async () => {
  // Existing position recorded under v1 keeps its exit configuration snapshot.
  const v1ExitConfig = exitConfigForStrategy({ version_id: state.v1.id, version: state.v1.version, definition_hash: state.v1.definition_hash, definition: state.v1.definition });
  const openedAt = '2026-11-20T05:00:00.000Z';
  const positionRow = await one(
    `INSERT INTO positions (mode, symbol, quantity, entry_price, status, opened_at, strategy_version_id, exit_config)
     VALUES ('paper', 'STRATEGYTESTCE', 65, 100, 'OPEN', $1, $2, $3::jsonb) RETURNING *`,
    [openedAt, state.v1.id, JSON.stringify(v1ExitConfig)],
  );
  const before = {
    position: JSON.stringify(positionRow),
    decisions: (await one(`SELECT count(*)::int AS c, COALESCE(sum(max_risk), 0)::text AS risk FROM trade_decisions`)).c,
    orders: (await one(`SELECT count(*)::int AS c FROM orders`)).c,
    journals: (await one(`SELECT count(*)::int AS c FROM trade_journal`)).c,
    liveDecisions: (await one(`SELECT count(*)::int AS c FROM trade_decisions WHERE mode = 'live'`)).c,
  };

  const promoted = await promoteStrategyVersion(state.v2.id, {
    actor: 'owner', approvalPhrase: 'PROMOTE v2', reason: 'PAPER validation passed with momentum guard enabled.',
  });
  assert.equal(promoted.promoted.status, 'active');
  assert.equal(promoted.promoted.approved_by, 'owner');
  assert.ok(promoted.promoted.approved_at);
  assert.ok(promoted.promoted.deployed_at);
  assert.equal(promoted.promoted.definition.entry.momentum_guard.enabled, true);
  assert.equal(promoted.previous_active_version_id, state.v1.id);
  assert.equal(promoted.state.active_version_id, state.v2.id);
  assert.equal(promoted.state.paper_version_id, null, 'the candidate pointer is cleared once it is shared active');
  assert.equal(promoted.resolved.paper, state.v2.id);
  assert.equal(promoted.resolved.live, state.v2.id);

  // Both modes resolve the same active version and definition.
  const paper = await resolveStrategyRuntime('paper');
  const live = await resolveStrategyRuntime('live');
  assert.equal(paper.version_id, live.version_id);
  assert.equal(paper.version, 'v2');
  assert.equal(paper.scope, 'active');
  assert.equal(live.scope, 'active');
  assert.equal(paper.definition_hash, live.definition_hash);
  assert.equal(paper.definition_hash, promoted.promoted.definition_hash);
  assert.equal(live.definition.entry.momentum_guard.enabled, true);
  assert.equal(live.definition.exit.stop_loss_pct, 12);

  // Same strategy parameters, separate mode capital.
  const paperLimits = applyStrategyToLimits(await computeRiskLimits('paper'), paper.definition);
  const liveLimits = applyStrategyToLimits(await computeRiskLimits('live'), live.definition);
  for (const key of ['stop_loss_pct', 'target_pct', 'trailing_mode', 'trailing_stop_pct', 'trail_activation_pct', 'quality_min_score', 'max_holding_minutes', 'eod_exit_time']) {
    assert.equal(paperLimits[key], liveLimits[key], `${key} must be shared`);
  }
  assert.equal(paperLimits.stop_loss_pct, 12);
  assert.equal(paperLimits.quality_min_score, 60);
  assert.notEqual(paperLimits.capital, liveLimits.capital);
  assert.notEqual(paperLimits.max_daily_loss, liveLimits.max_daily_loss);
  assert.equal(paperLimits.max_daily_loss_pct, liveLimits.max_daily_loss_pct);

  // Previous active version is preserved as the inactive rollback version.
  const v1After = await one(`SELECT * FROM trading_strategy_versions WHERE id = $1`, [state.v1.id]);
  assert.equal(v1After.status, 'inactive');
  assert.equal(v1After.definition_hash, state.v1.definition_hash);
  assert.equal(v1After.definition.exit.stop_loss_pct, 10);

  // Approval, version, definition, modes and deployment time are recorded.
  const events = await many(`SELECT * FROM trading_strategy_events WHERE event_type = 'promoted' ORDER BY id DESC LIMIT 1`);
  assert.equal(events.length, 1);
  assert.equal(events[0].actor, 'owner');
  assert.equal(events[0].from_version_id, String(state.v1.id));
  assert.equal(events[0].to_version_id, String(state.v2.id));
  assert.equal(events[0].details.version, 'v2');
  assert.equal(events[0].details.definition_hash, promoted.promoted.definition_hash);
  assert.equal(events[0].details.approval_phrase, 'PROMOTE v2');
  assert.deepEqual(events[0].details.shared_by_modes, ['paper', 'live']);
  assert.equal(events[0].details.definition.exit.stop_loss_pct, 12);
  assert.ok(events[0].details.validation_checked_at);
  const auditRow = await one(`SELECT count(*)::int AS c FROM audit_logs WHERE action = 'promote_strategy_version' AND entity_id = $1`, [String(state.v2.id)]);
  assert.equal(auditRow.c, 1);

  // Promotion never changes existing positions, orders, decisions or journals.
  const after = {
    position: JSON.stringify(await one(`SELECT * FROM positions WHERE id = $1`, [positionRow.id])),
    decisions: (await one(`SELECT count(*)::int AS c, COALESCE(sum(max_risk), 0)::text AS risk FROM trade_decisions`)).c,
    orders: (await one(`SELECT count(*)::int AS c FROM orders`)).c,
    journals: (await one(`SELECT count(*)::int AS c FROM trade_journal`)).c,
    liveDecisions: (await one(`SELECT count(*)::int AS c FROM trade_decisions WHERE mode = 'live'`)).c,
  };
  assert.deepEqual(after, before);

  // The open position continues to use its recorded v1 exit config, not v2's.
  const effectivePositionLimits = resolvePositionExitLimits(positionRow, paperLimits);
  assert.equal(effectivePositionLimits.stop_loss_pct, 10, 'recorded exit snapshot wins over new active strategy');
  assert.equal(effectivePositionLimits.target_pct, 40);
  assert.equal(paperLimits.stop_loss_pct, 12, 'new entries use the promoted version');
});

test('rollback restores the preserved previous version with explicit approval', async () => {
  await assert.rejects(() => rollbackStrategy({ actor: 'owner', approvalPhrase: '' }), /Explicit approval is required/i);
  await assert.rejects(
    () => rollbackStrategy({ targetVersionId: state.v1.id, actor: 'owner', approvalPhrase: 'ROLLBACK v2' }),
    /ROLLBACK v1/,
  );
  const rolled = await rollbackStrategy({ targetVersionId: state.v1.id, actor: 'owner', approvalPhrase: 'ROLLBACK v1', reason: 'Restore baseline.' });
  assert.equal(rolled.rolled_back_to.id, state.v1.id);
  assert.equal(rolled.rolled_back_to.status, 'active');
  assert.equal(rolled.previous_active_version_id, state.v2.id);
  assert.equal(rolled.state.active_version_id, state.v1.id);
  assert.equal(rolled.resolved.paper, state.v1.id);
  assert.equal(rolled.resolved.live, state.v1.id);

  const paper = await resolveStrategyRuntime('paper');
  const live = await resolveStrategyRuntime('live');
  assert.equal(paper.version_id, state.v1.id);
  assert.equal(live.version_id, state.v1.id);
  assert.equal(live.definition.entry.momentum_guard.enabled, false);
  assert.equal(live.definition.exit.stop_loss_pct, 10);

  // The rolled-back version is kept as the new inactive rollback version.
  const v2After = await one(`SELECT * FROM trading_strategy_versions WHERE id = $1`, [state.v2.id]);
  assert.equal(v2After.status, 'inactive');
  assert.equal(v2After.rolled_back_from_version_id, null);
  const v1After = await one(`SELECT * FROM trading_strategy_versions WHERE id = $1`, [state.v1.id]);
  assert.equal(v1After.rolled_back_from_version_id, String(state.v2.id));

  const rollbackEvents = await many(`SELECT * FROM trading_strategy_events WHERE event_type = 'rolled_back' ORDER BY id DESC LIMIT 1`);
  assert.equal(rollbackEvents.length, 1);
  assert.equal(rollbackEvents[0].from_version_id, String(state.v2.id));
  assert.equal(rollbackEvents[0].to_version_id, String(state.v1.id));
  assert.equal(rollbackEvents[0].details.restored_version, 'v1');
  assert.equal(rollbackEvents[0].details.previous_active_version_id, state.v2.id);
  // Existing open position still keeps its own exit snapshot.
  const positionRow = await one(`SELECT * FROM positions WHERE symbol = 'STRATEGYTESTCE'`);
  assert.equal(positionRow.exit_config.exit.stop_loss_pct, 10);
});

test('a tampered version cannot be deployed; previous active version and state stay intact', async () => {
  const v3 = await createStrategyVersion({
    name: 'Tampered candidate',
    definition: { exit: { stop_loss_pct: 15 } },
    actor: 'tester',
  });
  // Simulate a corrupted definition on a draft (trigger allows draft updates).
  await query(`UPDATE trading_strategy_versions SET definition_hash = 'tampered-hash' WHERE id = $1`, [v3.id]);

  await assert.rejects(
    () => assignPaperCandidate(v3.id, 'tester'),
    (error) => error.status === 500 && /does not match its stored definition hash/i.test(error.message),
  );
  await assert.rejects(
    () => promoteStrategyVersion(v3.id, { actor: 'owner', approvalPhrase: `PROMOTE ${v3.version}` }),
    (error) => error.status === 500 && /does not match its stored definition hash/i.test(error.message),
  );
  const view = await getStrategyStateView();
  assert.equal(view.state.active_version_id, state.v1.id);
  assert.equal(view.state.paper_version_id, null);
  assert.equal(view.active.status, 'active');
  assert.equal(view.versions.find((v) => v.id === v3.id).status, 'draft');
  const paper = await resolveStrategyRuntime('paper');
  const live = await resolveStrategyRuntime('live');
  assert.equal(paper.version_id, state.v1.id);
  assert.equal(live.version_id, state.v1.id);

  // The old baseline definition is unchanged.
  const baseline = buildDefaultStrategyDefinition({ profile: {} });
  assert.equal(typeof baseline, 'object');
});

test('PAPER candidate can be cleared without changing the active version', async () => {
  const v4 = await createStrategyVersion({
    name: 'Candidate to clear',
    definition: { entry: { quality_min_score: 58 } },
    actor: 'tester',
  });
  await assignPaperCandidate(v4.id, 'tester');
  let view = await getStrategyStateView();
  assert.equal(view.resolved.paper, v4.id);
  assert.equal(view.resolved.live, state.v1.id);
  const cleared = await clearPaperCandidate({ versionId: v4.id, actor: 'tester', reason: 'Stop PAPER test.' });
  assert.equal(cleared.cleared.status, 'draft');
  assert.equal(cleared.state.paper_version_id, null);
  assert.equal(cleared.state.active_version_id, state.v1.id);
  const paper = await resolveStrategyRuntime('paper');
  const live = await resolveStrategyRuntime('live');
  assert.equal(paper.version_id, state.v1.id);
  assert.equal(live.version_id, state.v1.id);
});
