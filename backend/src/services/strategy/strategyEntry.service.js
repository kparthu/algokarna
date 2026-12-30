// Shared strategy entry decision helpers used by the one common engine.
// PAPER and LIVE call these same functions. Nothing here is mode specific
// except the explicit PAPER/LIVE arming and position-slot checks.
import { one } from '../../db.js';
import { todayIst } from '../../lib/time.js';
import { evaluateMomentumGuardRule } from './momentumGuardRule.service.js';

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

// Last closed position exit today for this mode, at or before the decision
// time. Used only for the re-entry scope of the momentum guard.
export async function getLastExitReasonForMode(mode, now = new Date(), { runQuery = one } = {}) {
  const safeMode = mode === 'live' ? 'live' : 'paper';
  const day = todayIst(new Date(now));
  const row = await runQuery(
    `SELECT exit_reason FROM positions
      WHERE mode = $1 AND status = 'CLOSED' AND closed_at IS NOT NULL AND closed_at <= $2
        AND (closed_at AT TIME ZONE 'Asia/Kolkata')::date = $3
      ORDER BY closed_at DESC, id DESC LIMIT 1`,
    [safeMode, new Date(now).toISOString(), day],
  );
  return row?.exit_reason ?? null;
}

// Evaluate the momentum guard for a chosen candidate only when the resolved
// strategy version enables it. Disabled guard means no extra work and no block.
export async function evaluateStrategyEntryGuard({ strategy, mode, now, selection }) {
  const guard = strategy?.definition?.entry?.momentum_guard;
  if (!guard?.enabled) return null;
  if (!selection) return null;
  const lastExitReason = await getLastExitReasonForMode(mode, now).catch(() => null);
  return evaluateMomentumGuardRule({
    mode,
    now,
    selection,
    lastExitReason,
    thresholdPct: guard.threshold_pct,
    scope: guard.scope,
  });
}

// Pure entry gate decision shared by PAPER and LIVE. Identical inputs produce
// identical output, including the guard block. LIVE alone needs liveAllowed.
export function evaluateEntryGateOutcome({
  enabled,
  mode = 'paper',
  liveAllowed = false,
  openPositions = 0,
  gateAllowed = false,
  gateReasons = [],
  planOk = false,
  planReason = null,
  qualityTotal = null,
  minQuality = 55,
  guard = null,
} = {}) {
  const reasons = [];
  if (!planOk && planReason) reasons.push(planReason);
  if (!gateAllowed) reasons.push(...(gateReasons ?? []));
  if (mode === 'live' && !liveAllowed) reasons.push('Live execution is not armed or disabled by configuration.');
  if (Number(openPositions) > 0) reasons.push('A position is already open; only one trade is allowed at a time.');
  let qualityOk = true;
  if (qualityTotal != null && Number(qualityTotal) < Number(minQuality)) {
    qualityOk = false;
    reasons.push(`Trade quality score ${qualityTotal} is below the minimum ${minQuality}.`);
  }
  const guardBlocked = Boolean(guard?.would_block);
  if (guardBlocked) reasons.push(guard.reason || 'Momentum guard blocked the entry.');
  const allowed = Boolean(
    enabled
    && gateAllowed
    && planOk
    && qualityOk
    && !guardBlocked
    && Number(openPositions) === 0
    && (mode === 'paper' || liveAllowed),
  );
  return {
    allowed,
    reasons,
    quality_ok: qualityOk,
    quality_blocked: !qualityOk,
    guard_blocked: guardBlocked,
    guard,
  };
}

export { httpError };
