// Read-only reports for the PAPER-only shadow momentum guard.
// Guard A: 5% divergence below the last closed candle close, all entries.
// Guard D: same 5% condition, only for re-entry after a stop-like exit.
// This module never writes and never blocks an entry.
import { many } from '../../db.js';
import {
  classifyShadowOutcome,
  SHADOW_MOMENTUM_GUARD_THRESHOLD_PCT,
} from './shadowMomentumGuard.service.js';

const REPORT_SQL = `
  SELECT s.id, s.ts, s.mode, s.decision_id, s.decision_mode AS snapshot_decision_mode,
         s.symbol, s.option_type, s.live_premium, s.live_quote_at, s.quote_freshness,
         s.quote_age_seconds, s.last_closed_candle_at, s.last_closed_close, s.candle_age_seconds,
         s.divergence_pct, s.signal_momentum_pct, s.momentum_source_candle_at,
         s.is_reentry_after_stop, s.guard_threshold_pct, s.would_block, s.would_block_a, s.would_block_d,
         s.data_status, s.block_reason, s.snapshot_source, s.actual_decision, s.decision_status,
         d.mode AS decision_mode, d.status AS current_decision_status,
         j.id AS journal_id, j.exit_time, j.net_pnl, j.exit_reason,
         COALESCE(jc.journal_count, 0) AS journal_count,
         COALESCE(jc.non_paper_journal_count, 0) AS non_paper_journal_count
    FROM shadow_momentum_guard s
    LEFT JOIN trade_decisions d ON d.id = s.decision_id
    LEFT JOIN LATERAL (
      SELECT tj.id, tj.exit_time, tj.net_pnl, tj.exit_reason
        FROM trade_journal tj
       WHERE tj.decision_id = s.decision_id AND tj.mode = 'paper'
       ORDER BY tj.id DESC LIMIT 1
    ) j ON true
    LEFT JOIN LATERAL (
      SELECT count(*)::int AS journal_count,
             count(*) FILTER (WHERE tj.mode <> 'paper')::int AS non_paper_journal_count
        FROM trade_journal tj
       WHERE tj.decision_id = s.decision_id
    ) jc ON true
   WHERE s.mode = 'paper'
     AND ($1::text IS NULL OR s.symbol LIKE $1 || '%')
   ORDER BY s.ts ASC, s.id ASC
`;

function numOrNull(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function round2(value) {
  return Number(Number(value || 0).toFixed(2));
}

function sumNet(rows) {
  return round2(rows.reduce((total, row) => total + (row.outcome.net_pnl ?? 0), 0));
}

function countBy(rows, keyFn) {
  const out = {};
  for (const row of rows) {
    const key = keyFn(row);
    out[key] = (out[key] || 0) + 1;
  }
  return out;
}

function summarizeGuard(rows, guardKey) {
  const flag = guardKey === 'A' ? 'would_block_a' : 'would_block_d';
  const flagged = rows.filter((row) => row[flag]);
  const flaggedComplete = flagged.filter((row) => row.outcome.status === 'COMPLETE');
  const complete = rows.filter((row) => row.outcome.status === 'COMPLETE');
  const unavailable = rows.filter((row) => row.outcome.status !== 'COMPLETE');
  return {
    guard: guardKey,
    label: guardKey === 'A'
      ? 'Guard A: live premium 5% or more below the last closed candle close (all entries)'
      : 'Guard D: live premium 5% or more below the last closed candle close (re-entry after stop-like exit only)',
    threshold_pct: SHADOW_MOMENTUM_GUARD_THRESHOLD_PCT,
    candidates: rows.length,
    blocked_candidates: flagged.length,
    blocked_candidates_with_valid_data: flagged.filter((row) => row.data_status === 'OK').length,
    blocked_candidates_with_data_problem: flagged.filter((row) => row.data_status !== 'OK').length,
    executed_trades: complete.length,
    executed_outcomes: countBy(complete, (row) => row.outcome.bucket),
    executed_net_pnl: sumNet(complete),
    profitable_entries_flagged: flaggedComplete.filter((row) => row.outcome.bucket === 'PROFIT').length,
    losing_entries_flagged: flaggedComplete.filter((row) => row.outcome.bucket === 'LOSS').length,
    breakeven_entries_flagged: flaggedComplete.filter((row) => row.outcome.bucket === 'BREAKEVEN').length,
    flagged_completed_net_pnl: sumNet(flaggedComplete),
    unavailable_outcomes: unavailable.length,
    unavailable_reasons: countBy(unavailable, (row) => row.outcome.reason),
    flagged_with_unavailable_outcome: flagged.filter((row) => row.outcome.status !== 'COMPLETE').length,
    blocked_candidates_detail: flagged.map((row) => ({
      shadow_id: row.id,
      ts: row.ts,
      decision_id: row.decision_id,
      symbol: row.symbol,
      option_type: row.option_type,
      live_premium: numOrNull(row.live_premium),
      last_closed_close: numOrNull(row.last_closed_close),
      divergence_pct: numOrNull(row.divergence_pct),
      is_reentry_after_stop: Boolean(row.is_reentry_after_stop),
      data_status: row.data_status,
      block_reason: row.block_reason,
      actual_decision: row.actual_decision,
      decision_status: row.decision_status,
      current_decision_status: row.current_decision_status,
      outcome_status: row.outcome.status,
      outcome_bucket: row.outcome.bucket,
      outcome_reason: row.outcome.reason,
      net_pnl: row.outcome.net_pnl,
      exit_reason: row.outcome.exit_reason,
    })),
  };
}

// Pure report builder: takes rows that already contain the joined decision and
// journal fields. No database access.
export function buildShadowMomentumGuardReport(rows = [], { generatedAt = new Date() } = {}) {
  const normalized = rows.map((row) => {
    const wouldBlockA = Boolean(row.would_block_a ?? row.would_block);
    const wouldBlockD = row.would_block_d == null
      ? Boolean(wouldBlockA && row.is_reentry_after_stop)
      : Boolean(row.would_block_d);
    return {
      ...row,
      decision_mode: row.decision_mode ?? row.snapshot_decision_mode ?? null,
      would_block_a: wouldBlockA,
      would_block_d: wouldBlockD,
      outcome: classifyShadowOutcome(row),
    };
  });
  return {
    generated_at: new Date(generatedAt).toISOString(),
    mode: 'paper',
    threshold_pct: SHADOW_MOMENTUM_GUARD_THRESHOLD_PCT,
    total_shadow_rows: normalized.length,
    guards: {
      A: summarizeGuard(normalized, 'A'),
      D: summarizeGuard(normalized, 'D'),
    },
    rows: normalized,
  };
}

// Read-only database report. Pass symbolPrefix to limit the report to a test
// subset. No shadow, decision or journal row is changed.
export async function getShadowMomentumGuardReport({ runQuery = many, symbolPrefix = null } = {}) {
  const rows = await runQuery(REPORT_SQL, [symbolPrefix]);
  return buildShadowMomentumGuardReport(rows);
}
