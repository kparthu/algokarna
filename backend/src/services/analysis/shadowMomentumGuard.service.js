// PAPER-only shadow logger for the stale-momentum entry guard.
// It only records what Guard A and Guard D would have decided for a potential
// paper entry. It never blocks, changes or delays an entry. It never fetches a
// new quote or a new candle: every market value comes from the decision-time
// selection snapshot that the entry decision itself used.
//
// This logger is observational. The actual blocking rule lives in the shared
// strategy engine (strategy/momentumGuardRule.service.js) and is enabled only
// by a promoted strategy version.
import { one, query } from '../../db.js';
import { todayIst } from '../../lib/time.js';
import { logEvent } from '../audit.service.js';
import {
  evaluateMomentumGuardRule,
  isStopLikeExit,
  STOP_LIKE_EXIT_REASONS,
} from '../strategy/momentumGuardRule.service.js';

export const SHADOW_MOMENTUM_GUARD_THRESHOLD_PCT = 5;
export const SNAPSHOT_SOURCE = 'decision_selection';

export function evaluateMomentumGuardSnapshot({
  now,
  mode,
  selection,
  decisionId = null,
  decision = null,
  decisionStatus = null,
  lastExitReason = null,
  thresholdPct = SHADOW_MOMENTUM_GUARD_THRESHOLD_PCT,
  quoteLiveSeconds,
  candleFreshSeconds,
} = {}) {
  if (mode !== 'paper' || !selection) return null;
  if (selection.instrument_token == null || !selection.symbol) return null;
  const rule = evaluateMomentumGuardRule({
    mode,
    now,
    selection,
    lastExitReason,
    thresholdPct,
    scope: 'all',
    ...(quoteLiveSeconds === undefined ? {} : { quoteLiveSeconds }),
    ...(candleFreshSeconds === undefined ? {} : { candleFreshSeconds }),
  });
  if (!rule) return null;
  return {
    ts: rule.ts,
    mode: 'paper',
    decision_id: decisionId ?? null,
    decision_mode: 'paper',
    symbol: selection.symbol,
    option_type: selection.option_type ?? null,
    live_premium: rule.live_premium,
    live_quote_at: rule.live_quote_at,
    quote_freshness: rule.quote_freshness,
    quote_age_seconds: rule.quote_age_seconds,
    last_closed_candle_at: rule.last_closed_candle_at,
    last_closed_close: rule.last_closed_close,
    candle_age_seconds: rule.candle_age_seconds,
    divergence_pct: rule.divergence_pct,
    signal_momentum_pct: rule.signal_momentum_pct,
    momentum_source_candle_at: rule.momentum_source_candle_at,
    is_reentry_after_stop: rule.is_reentry_after_stop,
    guard_threshold_pct: rule.guard_threshold_pct,
    would_block: rule.would_block,
    would_block_a: rule.would_block,
    would_block_d: rule.is_reentry_after_stop && rule.would_block,
    data_status: rule.data_status,
    block_reason: rule.block_reason,
    snapshot_source: SNAPSHOT_SOURCE,
    actual_decision: decision ?? null,
    decision_status: decisionStatus ?? null,
  };
}

// Safe wrapper for the trading cycle: never throws. Returns null on any error,
// so a shadow bug can never stop or delay an entry.
export function buildMomentumGuardSnapshotSafe(input) {
  try {
    return evaluateMomentumGuardSnapshot(input);
  } catch {
    return null;
  }
}

// Read the last PAPER exit reason before the decision time. Used only to set
// the re-entry flag; it never reads the trade that is being decided.
export async function getLastPaperExitReasonBefore(ts, { runQuery = one } = {}) {
  const day = todayIst(new Date(ts));
  const lastExit = await runQuery(
    `SELECT exit_reason FROM trade_journal
      WHERE mode = 'paper' AND exit_time < $1
        AND (exit_time AT TIME ZONE 'Asia/Kolkata')::date = $2
      ORDER BY exit_time DESC, id DESC LIMIT 1`,
    [ts, day],
  );
  return lastExit?.exit_reason ?? null;
}

// Persist one frozen PAPER snapshot. This runs after the entry order. It never
// throws and never returns an error to the trading cycle.
export async function recordMomentumGuardShadow({ snapshot = null, lastExitReason } = {}) {
  if (!snapshot || snapshot.mode !== 'paper' || snapshot.decision_mode !== 'paper') return null;
  try {
    if (snapshot.decision_id != null) {
      const decision = await one(`SELECT mode FROM trade_decisions WHERE id = $1`, [snapshot.decision_id]);
      // Never write a shadow row for a missing or LIVE decision.
      if (!decision || decision.mode !== 'paper') return null;
    }
    const exitReason = lastExitReason === undefined
      ? await getLastPaperExitReasonBefore(snapshot.ts)
      : lastExitReason;
    const isReentry = isStopLikeExit(exitReason);
    const row = {
      ...snapshot,
      is_reentry_after_stop: isReentry,
      would_block_d: isReentry && Boolean(snapshot.would_block_a),
    };
    const inserted = await query(
      `INSERT INTO shadow_momentum_guard
         (ts, mode, decision_id, decision_mode, symbol, option_type, live_premium, live_quote_at, quote_freshness,
          quote_age_seconds, last_closed_candle_at, last_closed_close, candle_age_seconds, divergence_pct,
          signal_momentum_pct, momentum_source_candle_at, is_reentry_after_stop, guard_threshold_pct,
          would_block, would_block_a, would_block_d, data_status, block_reason, snapshot_source,
          actual_decision, decision_status)
       VALUES ($1,'paper',$2,'paper',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)
       RETURNING id`,
      [
        row.ts, row.decision_id, row.symbol, row.option_type, row.live_premium, row.live_quote_at,
        row.quote_freshness, row.quote_age_seconds, row.last_closed_candle_at, row.last_closed_close,
        row.candle_age_seconds, row.divergence_pct, row.signal_momentum_pct, row.momentum_source_candle_at,
        row.is_reentry_after_stop, row.guard_threshold_pct, row.would_block, row.would_block_a, row.would_block_d,
        row.data_status, row.block_reason, row.snapshot_source, row.actual_decision, row.decision_status,
      ],
    );
    return { id: inserted.rows[0]?.id ?? null, ...row };
  } catch (error) {
    await logEvent('warn', 'agent', 'Momentum guard shadow log failed.', { error: error.message }, 'paper').catch(() => {});
    return null;
  }
}

// Classify the outcome of one shadow candidate. A candidate without a completed
// PAPER trade_journal row is UNAVAILABLE and is never counted as a win or loss.
export function classifyShadowOutcome(row = {}) {
  const base = { status: 'UNAVAILABLE', bucket: null, reason: null, net_pnl: null, exit_reason: null };
  if (row.decision_id == null) return { ...base, reason: 'NO_DECISION_LINK' };
  if (row.decision_mode != null && row.decision_mode !== 'paper') return { ...base, reason: 'MODE_MISMATCH' };
  if ((Number(row.non_paper_journal_count) || 0) > 0) return { ...base, reason: 'MODE_MISMATCH' };
  const count = Number(row.journal_count) || 0;
  const decisionStatus = String(row.current_decision_status ?? row.decision_status ?? '').toLowerCase();
  if (count === 0) {
    if (decisionStatus === 'blocked') return { ...base, reason: 'DECISION_BLOCKED_OR_EXECUTION_FAILED' };
    if (decisionStatus === 'proposed') return { ...base, reason: 'NOT_EXECUTED_PROPOSED' };
    return { ...base, reason: 'NO_JOURNAL_RECORD' };
  }
  if (count > 1) return { ...base, reason: 'MULTIPLE_JOURNAL_ROWS' };
  if (row.journal_id == null) return { ...base, reason: 'NO_JOURNAL_RECORD' };
  if (row.exit_time == null) return { ...base, reason: 'OPEN_POSITION_NO_EXIT' };
  const net = row.net_pnl == null ? null : Number(row.net_pnl);
  if (net == null || !Number.isFinite(net)) return { ...base, reason: 'MISSING_NET_PNL' };
  const bucket = net > 0 ? 'PROFIT' : net < 0 ? 'LOSS' : 'BREAKEVEN';
  return { status: 'COMPLETE', bucket, reason: null, net_pnl: net, exit_reason: row.exit_reason ?? null };
}

export { STOP_LIKE_EXIT_REASONS, isStopLikeExit };
