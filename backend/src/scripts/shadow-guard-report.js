// Read-only Guard A / Guard D report for the PAPER shadow momentum log.
// Usage: node src/scripts/shadow-guard-report.js [symbolPrefix]
import { closePool } from '../db.js';
import { getShadowMomentumGuardReport } from '../services/analysis/shadowMomentumGuardReport.service.js';

const symbolPrefix = process.argv[2] ?? null;

function fmt(value, digits = 2) {
  return value == null ? 'n/a' : Number(value).toFixed(digits);
}

try {
  const report = await getShadowMomentumGuardReport({ symbolPrefix });
  console.log(`PAPER shadow momentum guard report · rows: ${report.total_shadow_rows} · threshold: ${report.threshold_pct}%`);
  for (const key of ['A', 'D']) {
    const g = report.guards[key];
    console.log(`\n=== ${g.label} ===`);
    console.log(`Candidates: ${g.candidates}`);
    console.log(`Blocked candidates: ${g.blocked_candidates} (valid data: ${g.blocked_candidates_with_valid_data}, data problem: ${g.blocked_candidates_with_data_problem})`);
    console.log(`Executed trades: ${g.executed_trades} · outcomes: ${JSON.stringify(g.executed_outcomes)} · net: ${fmt(g.executed_net_pnl)}`);
    console.log(`Profitable entries flagged: ${g.profitable_entries_flagged} · losing entries flagged: ${g.losing_entries_flagged} · breakeven flagged: ${g.breakeven_entries_flagged} · flagged completed net: ${fmt(g.flagged_completed_net_pnl)}`);
    console.log(`Unavailable outcomes: ${g.unavailable_outcomes} ${JSON.stringify(g.unavailable_reasons)} · flagged with unavailable outcome: ${g.flagged_with_unavailable_outcome}`);
    if (g.blocked_candidates_detail.length) {
      console.log('Blocked candidates:');
      for (const b of g.blocked_candidates_detail) {
        console.log(`  - shadow #${b.shadow_id} · decision #${b.decision_id ?? '—'} · ${b.ts} · ${b.symbol} · live ${fmt(b.live_premium)} vs candle ${fmt(b.last_closed_close)} · divergence ${fmt(b.divergence_pct)}% · re-entry ${b.is_reentry_after_stop ? 'yes' : 'no'} · data ${b.data_status} · decision ${b.decision_status}/${b.current_decision_status ?? '—'} · outcome ${b.outcome_status}${b.outcome_bucket ? `/${b.outcome_bucket}` : ''}${b.outcome_reason ? `/${b.outcome_reason}` : ''} · net ${b.net_pnl == null ? 'n/a' : fmt(b.net_pnl)}`);
      }
    }
  }
  console.log(`\nSHADOW_REPORT_JSON ${JSON.stringify(report)}`);
} finally {
  await closePool();
}
