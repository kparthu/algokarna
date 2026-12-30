import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateMomentumGuardSnapshot,
  buildMomentumGuardSnapshotSafe,
  recordMomentumGuardShadow,
  classifyShadowOutcome,
  SHADOW_MOMENTUM_GUARD_THRESHOLD_PCT,
} from '../src/services/analysis/shadowMomentumGuard.service.js';

// 29 Dec 2026, 10:04:36.573 IST = 04:34:36.573 UTC. Decision 6398.
const NOW_1004 = '2026-12-29T04:34:36.573Z';
// 09:55 IST candle open = 04:25:00 UTC. It closes at 04:30:00 UTC.
const CANDLE_0955 = '2026-12-29T04:25:00.000Z';

// Build the same shape that scanSide puts in chosen.selection at decision time.
function makeSelection({
  symbol = 'NIFTY29DEC2625400CE',
  token = 12345,
  optionType = 'CE',
  premium = 43.45,
  quoteAt = '2026-12-29T04:34:35.000Z',
  quoteStatus = 'FRESH',
  candleAt = CANDLE_0955,
  close = 56.35,
  momentum = 25.92,
  withContract = true,
} = {}) {
  const base = { status: 'SELECTED', symbol, instrument_token: token, option_type: optionType, premium };
  if (!withContract) return base;
  return {
    ...base,
    analysis_contract: {
      symbol,
      instrument_token: token,
      option_type: optionType,
      last_updated: quoteAt,
      freshness: quoteStatus,
      quote_collection: { status: quoteStatus, age_seconds: 1.57 },
      option_momentum_pct: momentum,
      indicators: { last_close: close },
      analysis: {
        last_candle_at: candleAt,
        quote_freshness: { status: quoteStatus },
        option_momentum_pct: momentum,
        indicators: { last_close: close },
      },
      option_analysis: {
        last_candle_at: candleAt,
        option_momentum_pct: momentum,
        indicators: { last_close: close },
      },
    },
  };
}

function snap(selectionOverrides = {}, options = {}) {
  return evaluateMomentumGuardSnapshot({
    now: NOW_1004,
    mode: 'paper',
    selection: makeSelection(selectionOverrides),
    decisionId: 10,
    decision: 'BUY_CE',
    decisionStatus: 'executing',
    ...options,
  });
}

test('exact decision-time snapshot for 29 Dec 10:04:36 (decision 6398)', () => {
  const s = snap({}, { lastExitReason: 'STOP_LOSS' });
  assert.equal(s.mode, 'paper');
  assert.equal(s.decision_mode, 'paper');
  assert.equal(s.ts, NOW_1004);
  assert.equal(s.live_premium, 43.45);
  assert.equal(s.last_closed_close, 56.35);
  assert.equal(s.live_quote_at, '2026-12-29T04:34:35.000Z');
  assert.equal(s.last_closed_candle_at, CANDLE_0955);
  assert.equal(s.momentum_source_candle_at, CANDLE_0955);
  assert.equal(s.signal_momentum_pct, 25.92);
  assert.equal(s.quote_freshness, 'FRESH');
  assert.equal(s.quote_age_seconds, 1.573);
  // Age is measured from the candle timestamp (09:55 IST), the same as classifyCandle.
  assert.equal(s.candle_age_seconds, 576.573);
  assert.equal(s.divergence_pct, -22.89);
  assert.equal(s.data_status, 'OK');
  assert.equal(s.snapshot_source, 'decision_selection');
  assert.equal(s.would_block, true);
  assert.equal(s.would_block_a, true);
  assert.equal(s.is_reentry_after_stop, true);
  assert.equal(s.would_block_d, true);
});

test('10:00:06 first entry (+3.02%) is not blocked', () => {
  const s = snap(
    { premium: 58.05, quoteAt: '2026-12-29T04:30:05.000Z' },
    { now: '2026-12-29T04:30:06.530Z', lastExitReason: null },
  );
  assert.equal(s.divergence_pct, 3.02);
  assert.equal(s.candle_age_seconds, 306.53);
  assert.equal(s.data_status, 'OK');
  assert.equal(s.would_block_a, false);
  assert.equal(s.would_block_d, false);
});

test('positive and small negative divergence do not trigger the guard', () => {
  const up = snap({ premium: 60, close: 56.35 });
  assert.equal(up.divergence_pct, 6.48);
  assert.equal(up.would_block_a, false);
  const small = snap({ premium: 55.5, close: 56.35 });
  assert.equal(small.divergence_pct, -1.51);
  assert.equal(small.would_block_a, false);
});

test('exactly -5% blocks Guard A; Guard D applies only after a stop-like exit', () => {
  assert.equal(SHADOW_MOMENTUM_GUARD_THRESHOLD_PCT, 5);
  const first = snap({ premium: 95, close: 100 }, { lastExitReason: null });
  assert.equal(first.divergence_pct, -5);
  assert.equal(first.would_block_a, true);
  assert.equal(first.is_reentry_after_stop, false);
  assert.equal(first.would_block_d, false);

  for (const reason of ['STOP_LOSS', 'TRAILING_STOP', 'BREAKEVEN_STOP']) {
    const reentry = snap({ premium: 95, close: 100 }, { lastExitReason: reason });
    assert.equal(reentry.is_reentry_after_stop, true);
    assert.equal(reentry.would_block_d, true);
  }
  for (const reason of ['MANUAL_EXIT', 'TARGET', 'OPTION_MOMENTUM_DETERIORATION', null]) {
    assert.equal(snap({ premium: 95, close: 100 }, { lastExitReason: reason }).would_block_d, false);
  }
  const above = snap({ premium: 95.1, close: 100 });
  assert.equal(above.divergence_pct, -4.9);
  assert.equal(above.would_block_a, false);
});

test('missing live quote is rejected, not treated as valid', () => {
  const s = snap({ premium: null, quoteAt: null, quoteStatus: 'MISSING' });
  assert.equal(s.data_status, 'MISSING_QUOTE');
  assert.equal(s.would_block_a, true);
  assert.equal(s.divergence_pct, null);
  assert.equal(s.live_premium, null);
  assert.equal(s.live_quote_at, null);
});

test('stale live quote is rejected by status and by timestamp', () => {
  const byStatus = snap({ quoteStatus: 'STALE', quoteAt: '2026-12-29T04:33:20.000Z' });
  assert.equal(byStatus.data_status, 'STALE_QUOTE');
  assert.equal(byStatus.would_block_a, true);
  assert.equal(byStatus.divergence_pct, -22.89);

  const delayed = snap({ quoteStatus: 'DELAYED', quoteAt: '2026-12-29T04:34:25.000Z' });
  assert.equal(delayed.data_status, 'STALE_QUOTE');
  assert.equal(delayed.would_block_a, true);

  // Recorded FRESH, but the exchange timestamp is 11.573s before the decision (> 10s).
  const byAge = snap({ quoteAt: '2026-12-29T04:34:25.000Z' });
  assert.equal(byAge.quote_age_seconds, 11.573);
  assert.equal(byAge.data_status, 'STALE_QUOTE');
  assert.equal(byAge.would_block_a, true);
});

test('quote timestamp in the future is rejected', () => {
  const s = snap({ quoteAt: '2026-12-29T04:34:40.000Z' });
  assert.equal(s.data_status, 'QUOTE_TIMESTAMP_IN_FUTURE');
  assert.equal(s.would_block_a, true);
  assert.equal(s.quote_age_seconds, null);
});

test('missing candle is rejected', () => {
  const s = snap({ candleAt: null, close: null });
  assert.equal(s.data_status, 'MISSING_CANDLE');
  assert.equal(s.would_block_a, true);
  assert.equal(s.divergence_pct, null);
  assert.equal(s.last_closed_candle_at, null);
  assert.equal(s.momentum_source_candle_at, null);
});

test('stale candle (older than 600s from its timestamp) is rejected', () => {
  const s = snap({ candleAt: '2026-12-29T04:15:00.000Z' }); // 09:45 IST candle open
  assert.equal(s.candle_age_seconds, 1176.573);
  assert.equal(s.data_status, 'STALE_CANDLE');
  assert.equal(s.would_block_a, true);
  assert.equal(s.divergence_pct, -22.89);
});

test('candle that had not closed at the decision time is rejected', () => {
  // 10:00 IST candle (04:30 UTC). It closes at 10:05 IST, after the 10:04:36 decision.
  const s = snap({ candleAt: '2026-12-29T04:30:00.000Z', close: 43.2 });
  assert.equal(s.data_status, 'CANDLE_NOT_CLOSED');
  assert.equal(s.would_block_a, true);
  assert.equal(s.candle_age_seconds, 276.573);
});

test('candle timestamp in the future is rejected', () => {
  const s = snap({ candleAt: '2026-12-29T04:36:00.000Z' });
  assert.equal(s.data_status, 'CANDLE_TIMESTAMP_IN_FUTURE');
  assert.equal(s.would_block_a, true);
  assert.equal(s.candle_age_seconds, null);
});

test('zero, negative and non-numeric premium are rejected', () => {
  for (const premium of [0, -5, 'abc', Number.NaN]) {
    const s = snap({ premium });
    assert.equal(s.data_status, 'INVALID_PREMIUM', `premium ${String(premium)}`);
    assert.equal(s.would_block_a, true);
    assert.equal(s.divergence_pct, null);
  }
  const badClose = snap({ close: 0 });
  assert.equal(badClose.data_status, 'INVALID_CANDLE_CLOSE');
  assert.equal(badClose.would_block_a, true);
  assert.equal(badClose.divergence_pct, null);
});

test('multiple decisions in one session and multiple entries for one instrument', () => {
  const first = snap(
    { premium: 43.45, close: 56.35 },
    { now: NOW_1004, decisionId: 10 },
  );
  const second = snap(
    {
      premium: 41,
      quoteAt: '2026-12-29T04:38:29.000Z',
      candleAt: '2026-12-29T04:30:00.000Z',
      close: 43.2,
      momentum: 8.1,
    },
    { now: '2026-12-29T04:38:30.000Z', decisionId: 11, lastExitReason: 'STOP_LOSS' },
  );
  assert.equal(first.symbol, second.symbol);
  assert.equal(first.decision_id, 10);
  assert.equal(second.decision_id, 11);
  assert.notEqual(first.ts, second.ts);
  assert.equal(first.divergence_pct, -22.89);
  assert.equal(second.divergence_pct, -5.09);
  assert.equal(second.last_closed_candle_at, '2026-12-29T04:30:00.000Z');
  assert.equal(second.candle_age_seconds, 510);
  assert.equal(second.data_status, 'OK');
  assert.equal(second.would_block_a, true);
  assert.equal(second.would_block_d, true);
});

test('LIVE mode and invalid input never produce a shadow snapshot', () => {
  assert.equal(evaluateMomentumGuardSnapshot({ mode: 'live', now: NOW_1004, selection: makeSelection() }), null);
  assert.equal(evaluateMomentumGuardSnapshot({ mode: 'paper', now: 'not-a-date', selection: makeSelection() }), null);
  assert.equal(evaluateMomentumGuardSnapshot({ mode: 'paper', now: NOW_1004, selection: null }), null);
  assert.equal(evaluateMomentumGuardSnapshot({
    mode: 'paper', now: NOW_1004, selection: makeSelection({ symbol: null }),
  }), null);
});

test('snapshot builder wrapper never throws into the trading cycle', () => {
  const exploding = {
    status: 'SELECTED', symbol: 'X', instrument_token: 1, option_type: 'CE', premium: 10,
    get analysis_contract() { throw new Error('boom'); },
  };
  assert.throws(() => evaluateMomentumGuardSnapshot({ now: NOW_1004, mode: 'paper', selection: exploding }));
  assert.equal(buildMomentumGuardSnapshotSafe({ now: NOW_1004, mode: 'paper', selection: exploding }), null);
  const ok = buildMomentumGuardSnapshotSafe({ now: NOW_1004, mode: 'paper', selection: makeSelection() });
  assert.equal(ok.divergence_pct, -22.89);
});

test('recordMomentumGuardShadow exits before any database work for LIVE input', async () => {
  const paper = snap();
  assert.equal(await recordMomentumGuardShadow({ snapshot: null }), null);
  assert.equal(await recordMomentumGuardShadow({ snapshot: { ...paper, mode: 'live' } }), null);
  assert.equal(await recordMomentumGuardShadow({ snapshot: { ...paper, decision_mode: 'live' } }), null);
});

test('outcome classification: completed trades only count as profit or loss', () => {
  const closed = {
    decision_id: 10, decision_mode: 'paper', journal_count: 1, non_paper_journal_count: 0,
    journal_id: 5, exit_time: '2026-12-29T05:00:00Z', net_pnl: 120.5, exit_reason: 'TARGET',
  };
  assert.deepEqual(classifyShadowOutcome(closed), {
    status: 'COMPLETE', bucket: 'PROFIT', reason: null, net_pnl: 120.5, exit_reason: 'TARGET',
  });
  assert.equal(classifyShadowOutcome({ ...closed, net_pnl: '-159.57', exit_reason: 'OPTION_MOMENTUM_DETERIORATION' }).bucket, 'LOSS');
  assert.equal(classifyShadowOutcome({ ...closed, net_pnl: 0 }).bucket, 'BREAKEVEN');
});

test('outcome classification: unexecuted, failed, open and mismatched candidates are unavailable', () => {
  const base = { decision_id: 10, decision_mode: 'paper', journal_count: 0, non_paper_journal_count: 0 };
  assert.equal(classifyShadowOutcome({ ...base, decision_id: null }).reason, 'NO_DECISION_LINK');
  assert.equal(classifyShadowOutcome({ ...base, decision_mode: 'live' }).reason, 'MODE_MISMATCH');
  assert.equal(classifyShadowOutcome({ ...base, non_paper_journal_count: 1 }).reason, 'MODE_MISMATCH');

  // Rejected order or failed execution: no journal row.
  const blocked = classifyShadowOutcome({ ...base, decision_status: 'blocked', current_decision_status: 'blocked' });
  assert.equal(blocked.status, 'UNAVAILABLE');
  assert.equal(blocked.bucket, null);
  assert.equal(blocked.reason, 'DECISION_BLOCKED_OR_EXECUTION_FAILED');

  const proposed = classifyShadowOutcome({ ...base, decision_status: 'proposed', current_decision_status: 'proposed' });
  assert.equal(proposed.reason, 'NOT_EXECUTED_PROPOSED');
  const executedNoJournal = classifyShadowOutcome({ ...base, current_decision_status: 'executed' });
  assert.equal(executedNoJournal.reason, 'NO_JOURNAL_RECORD');

  // Entry without a completed exit.
  const open = classifyShadowOutcome({
    decision_id: 10, decision_mode: 'paper', journal_count: 1, non_paper_journal_count: 0,
    journal_id: 5, exit_time: null, net_pnl: null,
  });
  assert.equal(open.status, 'UNAVAILABLE');
  assert.equal(open.reason, 'OPEN_POSITION_NO_EXIT');

  // Ambiguous link: more than one journal row for one decision.
  const multiple = classifyShadowOutcome({
    decision_id: 10, decision_mode: 'paper', journal_count: 2, non_paper_journal_count: 0,
    journal_id: 5, exit_time: '2026-12-29T05:00:00Z', net_pnl: 50,
  });
  assert.equal(multiple.reason, 'MULTIPLE_JOURNAL_ROWS');

  const missingPnl = classifyShadowOutcome({
    decision_id: 10, decision_mode: 'paper', journal_count: 1, non_paper_journal_count: 0,
    journal_id: 5, exit_time: '2026-12-29T05:00:00Z', net_pnl: null,
  });
  assert.equal(missingPnl.reason, 'MISSING_NET_PNL');
});
