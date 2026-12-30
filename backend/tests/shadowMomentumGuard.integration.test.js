import test, { after } from 'node:test';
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

const { query, one, closePool } = await import('../src/db.js');
const {
  evaluateMomentumGuardSnapshot,
  recordMomentumGuardShadow,
} = await import('../src/services/analysis/shadowMomentumGuard.service.js');
const { getShadowMomentumGuardReport } = await import('../src/services/analysis/shadowMomentumGuardReport.service.js');

const PREFIX = `TESTSHADOW${Date.now()}`;
const REPORT_PREFIX = `${PREFIX}R`;
const NOW = '2026-12-29T04:34:36.573Z';
const CANDLE = '2026-12-29T04:25:00.000Z';

function makeSelection({ symbol, premium = 90, close = 100, token = 990001 }) {
  return {
    status: 'SELECTED',
    symbol,
    instrument_token: token,
    option_type: 'CE',
    premium,
    analysis_contract: {
      symbol,
      instrument_token: token,
      option_type: 'CE',
      last_updated: '2026-12-29T04:34:35.000Z',
      freshness: 'FRESH',
      quote_collection: { status: 'FRESH', age_seconds: 1.5 },
      option_momentum_pct: 12.5,
      indicators: { last_close: close },
      analysis: {
        last_candle_at: CANDLE,
        quote_freshness: { status: 'FRESH' },
        option_momentum_pct: 12.5,
        indicators: { last_close: close },
      },
      option_analysis: {
        last_candle_at: CANDLE,
        option_momentum_pct: 12.5,
        indicators: { last_close: close },
      },
    },
  };
}

function snapshotFor({ symbol, decisionId, premium = 90, close = 100, now = NOW, decisionStatus = 'executed' }) {
  return evaluateMomentumGuardSnapshot({
    now,
    mode: 'paper',
    selection: makeSelection({ symbol, premium, close }),
    decisionId,
    decision: 'BUY_CE',
    decisionStatus,
  });
}

async function insertDecision({ symbol, mode = 'paper', status = 'executed' }) {
  const row = await one(
    `INSERT INTO trade_decisions (decision, symbol, status, mode) VALUES ('BUY_CE', $1, $2, $3) RETURNING id`,
    [symbol, status, mode],
  );
  return row.id;
}

async function insertJournal({ decisionId, symbol, netPnl, exitTime = '2026-12-29T05:00:00.000Z', exitReason = 'TARGET' }) {
  const row = await one(
    `INSERT INTO trade_journal (ts, mode, decision_id, symbol, option_type, quantity, entry_price, exit_price,
                                net_pnl, exit_reason, entry_time, exit_time)
     VALUES (now(), 'paper', $1, $2, 'CE', 75, 100, 110, $3, $4, '2026-12-29T04:34:36.000Z', $5)
     RETURNING id`,
    [decisionId, symbol, netPnl, exitReason, exitTime],
  );
  return row.id;
}

async function cleanup() {
  await query(`DELETE FROM shadow_momentum_guard WHERE symbol LIKE $1`, [`${PREFIX}%`]);
  await query(`DELETE FROM trade_journal WHERE symbol LIKE $1`, [`${PREFIX}%`]);
  await query(`DELETE FROM trade_decisions WHERE symbol LIKE $1`, [`${PREFIX}%`]);
}

after(async () => {
  await cleanup();
  await closePool();
});

test('PAPER-only isolation: LIVE decisions never write to the shadow table', async () => {
  const liveSymbol = `${PREFIX}LIVE`;
  const liveId = await insertDecision({ symbol: liveSymbol, mode: 'live', status: 'blocked' });

  // Application-level guard: snapshot built for LIVE mode is null.
  assert.equal(evaluateMomentumGuardSnapshot({
    now: NOW, mode: 'live', selection: makeSelection({ symbol: liveSymbol }), decisionId: liveId,
  }), null);

  // Application-level guard: shadow logger refuses a snapshot that points to a LIVE decision.
  const paperSnap = snapshotFor({ symbol: liveSymbol, decisionId: liveId });
  assert.equal(await recordMomentumGuardShadow({ snapshot: paperSnap, lastExitReason: null }), null);

  // Database-level guard: mode = 'live' is rejected.
  await assert.rejects(
    query(
      `INSERT INTO shadow_momentum_guard (ts, mode, decision_id, symbol, would_block)
       VALUES (now(), 'live', NULL, $1, true)`,
      [liveSymbol],
    ),
    /paper|check/i,
  );

  // Database-level trigger: a paper row that points to a LIVE decision is rejected.
  await assert.rejects(
    query(
      `INSERT INTO shadow_momentum_guard (ts, mode, decision_mode, decision_id, symbol, would_block)
       VALUES (now(), 'paper', 'paper', $1, $2, true)`,
      [liveId, liveSymbol],
    ),
    /only paper/i,
  );

  const rows = await query(
    `SELECT count(*)::int AS n FROM shadow_momentum_guard WHERE decision_id = $1 OR symbol = $2`,
    [liveId, liveSymbol],
  );
  assert.equal(rows.rows[0].n, 0);
});

test('multiple decisions in one session and multiple entries for one instrument are stored separately', async () => {
  const symbol = `${PREFIX}MULTI`;
  const d1 = await insertDecision({ symbol, status: 'closed' });
  const d2 = await insertDecision({ symbol, status: 'blocked' });
  const s1 = snapshotFor({ symbol, decisionId: d1, premium: 43.45, close: 56.35, now: '2026-12-29T04:34:36.573Z' });
  const s2 = snapshotFor({
    symbol, decisionId: d2, premium: 41, close: 43.2, now: '2026-12-29T04:38:30.000Z', decisionStatus: 'blocked',
  });
  const r1 = await recordMomentumGuardShadow({ snapshot: s1, lastExitReason: null });
  const r2 = await recordMomentumGuardShadow({ snapshot: s2, lastExitReason: 'STOP_LOSS' });
  assert.ok(r1?.id);
  assert.equal(r1.divergence_pct, -22.89);
  assert.equal(r1.would_block_a, true);
  assert.equal(r1.would_block_d, false);
  assert.equal(r1.snapshot_source, 'decision_selection');
  assert.ok(r2?.id);
  assert.equal(r2.divergence_pct, -5.09);
  assert.equal(r2.would_block_a, true);
  assert.equal(r2.is_reentry_after_stop, true);
  assert.equal(r2.would_block_d, true);
  assert.equal(r2.decision_status, 'blocked');

  const stored = await query(
    `SELECT id, ts, decision_id, decision_mode, divergence_pct, would_block_a, would_block_d, snapshot_source
       FROM shadow_momentum_guard WHERE symbol = $1 ORDER BY id`,
    [symbol],
  );
  assert.equal(stored.rowCount, 2);
  assert.equal(stored.rows[0].decision_id, String(d1));
  assert.equal(stored.rows[1].decision_id, String(d2));
  assert.equal(stored.rows[0].decision_mode, 'paper');
  assert.equal(stored.rows[1].decision_mode, 'paper');
  assert.equal(Number(stored.rows[0].divergence_pct), -22.89);
  assert.equal(Number(stored.rows[1].divergence_pct), -5.09);
  assert.equal(new Date(stored.rows[0].ts).toISOString(), '2026-12-29T04:34:36.573Z');
  assert.equal(new Date(stored.rows[1].ts).toISOString(), '2026-12-29T04:38:30.000Z');
});

test('Guard A and Guard D reports classify completed, flagged, unexecuted and open outcomes', async () => {
  // Guard A / Guard D test set. All symbols start with REPORT_PREFIX.
  // 1. Flagged by A, completed PROFIT, not a re-entry.
  const profitSym = `${REPORT_PREFIX}-PROFIT`;
  const profitId = await insertDecision({ symbol: profitSym, status: 'closed' });
  await insertJournal({ decisionId: profitId, symbol: profitSym, netPnl: 120 });
  await recordMomentumGuardShadow({
    snapshot: snapshotFor({ symbol: profitSym, decisionId: profitId, premium: 90, close: 100 }),
    lastExitReason: null,
  });

  // 2. Flagged by A and D, completed LOSS, re-entry after STOP_LOSS.
  const lossSym = `${REPORT_PREFIX}-LOSS`;
  const lossId = await insertDecision({ symbol: lossSym, status: 'closed' });
  await insertJournal({
    decisionId: lossId, symbol: lossSym, netPnl: -80, exitReason: 'OPTION_MOMENTUM_DETERIORATION',
  });
  await recordMomentumGuardShadow({
    snapshot: snapshotFor({ symbol: lossSym, decisionId: lossId, premium: 90, close: 100 }),
    lastExitReason: 'STOP_LOSS',
  });

  // 3. Flagged by A and D, but the decision was blocked: no trade. Must NOT count as a loss.
  const blockedSym = `${REPORT_PREFIX}-BLOCKED`;
  const blockedId = await insertDecision({ symbol: blockedSym, status: 'blocked' });
  await recordMomentumGuardShadow({
    snapshot: snapshotFor({ symbol: blockedSym, decisionId: blockedId, premium: 90, close: 100, decisionStatus: 'blocked' }),
    lastExitReason: 'STOP_LOSS',
  });

  // 4. Not flagged, executed, exit still open: outcome unavailable.
  const openSym = `${REPORT_PREFIX}-OPEN`;
  const openId = await insertDecision({ symbol: openSym, status: 'executed' });
  await insertJournal({ decisionId: openId, symbol: openSym, netPnl: null, exitTime: null });
  await recordMomentumGuardShadow({
    snapshot: snapshotFor({ symbol: openSym, decisionId: openId, premium: 101, close: 100 }),
    lastExitReason: null,
  });

  // 5. Not flagged, decision executed but no journal row exists: unavailable.
  const noJournalSym = `${REPORT_PREFIX}-NOJOURNAL`;
  const noJournalId = await insertDecision({ symbol: noJournalSym, status: 'executed' });
  await recordMomentumGuardShadow({
    snapshot: snapshotFor({ symbol: noJournalSym, decisionId: noJournalId, premium: 101, close: 100 }),
    lastExitReason: null,
  });

  // 6. Not flagged, two journal rows for one decision: ambiguous, unavailable.
  const multiSym = `${REPORT_PREFIX}-MULTIPLE`;
  const multiId = await insertDecision({ symbol: multiSym, status: 'closed' });
  await insertJournal({ decisionId: multiId, symbol: multiSym, netPnl: 10 });
  await insertJournal({ decisionId: multiId, symbol: multiSym, netPnl: -20 });
  await recordMomentumGuardShadow({
    snapshot: snapshotFor({ symbol: multiSym, decisionId: multiId, premium: 101, close: 100 }),
    lastExitReason: 'TARGET',
  });

  // 7. Not flagged, completed PROFIT.
  const notFlaggedSym = `${REPORT_PREFIX}-CLEAN`;
  const notFlaggedId = await insertDecision({ symbol: notFlaggedSym, status: 'closed' });
  await insertJournal({ decisionId: notFlaggedId, symbol: notFlaggedSym, netPnl: 50 });
  await recordMomentumGuardShadow({
    snapshot: snapshotFor({ symbol: notFlaggedSym, decisionId: notFlaggedId, premium: 101, close: 100 }),
    lastExitReason: null,
  });

  const report = await getShadowMomentumGuardReport({ symbolPrefix: REPORT_PREFIX });
  assert.equal(report.total_shadow_rows, 7);
  for (const row of report.rows) {
    assert.equal(row.mode, 'paper');
    assert.equal(row.decision_mode, 'paper');
  }

  const a = report.guards.A;
  assert.equal(a.candidates, 7);
  assert.equal(a.blocked_candidates, 3);
  assert.equal(a.blocked_candidates_with_valid_data, 3);
  assert.equal(a.executed_trades, 3);
  assert.deepEqual(a.executed_outcomes, { PROFIT: 2, LOSS: 1 });
  assert.equal(a.executed_net_pnl, 90);
  assert.equal(a.profitable_entries_flagged, 1);
  assert.equal(a.losing_entries_flagged, 1);
  assert.equal(a.breakeven_entries_flagged, 0);
  assert.equal(a.flagged_completed_net_pnl, 40);
  assert.equal(a.unavailable_outcomes, 4);
  assert.deepEqual(a.unavailable_reasons, {
    DECISION_BLOCKED_OR_EXECUTION_FAILED: 1,
    OPEN_POSITION_NO_EXIT: 1,
    NO_JOURNAL_RECORD: 1,
    MULTIPLE_JOURNAL_ROWS: 1,
  });
  assert.equal(a.flagged_with_unavailable_outcome, 1);

  const d = report.guards.D;
  assert.equal(d.candidates, 7);
  assert.equal(d.blocked_candidates, 2);
  assert.equal(d.executed_trades, 3);
  assert.equal(d.profitable_entries_flagged, 0);
  assert.equal(d.losing_entries_flagged, 1);
  assert.equal(d.flagged_completed_net_pnl, -80);
  assert.equal(d.unavailable_outcomes, 4);
  assert.equal(d.flagged_with_unavailable_outcome, 1);

  const aBlocked = Object.fromEntries(a.blocked_candidates_detail.map((b) => [b.symbol, b]));
  assert.equal(aBlocked[profitSym].outcome_bucket, 'PROFIT');
  assert.equal(aBlocked[profitSym].net_pnl, 120);
  assert.equal(aBlocked[lossSym].outcome_bucket, 'LOSS');
  assert.equal(aBlocked[lossSym].net_pnl, -80);
  assert.equal(aBlocked[blockedSym].outcome_status, 'UNAVAILABLE');
  assert.equal(aBlocked[blockedSym].outcome_bucket, null);
  assert.equal(aBlocked[blockedSym].outcome_reason, 'DECISION_BLOCKED_OR_EXECUTION_FAILED');

  const dBlockedSymbols = d.blocked_candidates_detail.map((b) => b.symbol).sort();
  assert.deepEqual(dBlockedSymbols, [lossSym, blockedSym].sort());
});
