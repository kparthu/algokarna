// Read-only PAPER/LIVE isolation audit. It never edits or deletes records.
// Usage: node src/scripts/audit-mode-isolation.js [--strict]
import { many, closePool } from '../db.js';

const strict = process.argv.includes('--strict');

const TABLES = [
  'trade_decisions', 'orders', 'positions', 'trade_executions', 'trade_journal',
  'risk_state', 'daily_performance', 'stop_modifications', 'risk_calculations',
  'performance_snapshots', 'system_events', 'local_notifications', 'ai_analyses', 'audit_logs',
];

async function main() {
  const counts = [];
  for (const table of TABLES) {
    const row = await many(
      `SELECT coalesce(mode, '<NULL>') AS mode, count(*)::int AS count
         FROM ${table} GROUP BY 1 ORDER BY 1`,
    );
    counts.push({ table, modes: row });
  }
  const issues = await many(
    `SELECT table_name, record_id, issue, detail FROM mode_isolation_audit ORDER BY table_name, record_id`,
  );

  console.log('[mode-audit] Row counts by mode (NULL means unclassified history, never guessed):');
  for (const item of counts) {
    const summary = item.modes.map((m) => `${m.mode}=${m.count}`).join(', ') || 'EMPTY';
    console.log(`  ${item.table}: ${summary}`);
  }
  console.log(`[mode-audit] Suspected contamination rows: ${issues.length}`);
  for (const issue of issues.slice(0, 200)) {
    console.log(`  ${issue.table_name} #${issue.record_id} ${issue.issue}: ${issue.detail}`);
  }
  if (issues.length > 200) console.log(`  ... ${issues.length - 200} more rows.`);

  console.log('[mode-audit] Review strategy: keep the records, inspect each row in mode_isolation_audit,');
  console.log('[mode-audit] correct only rows with proven mode evidence through an operator-reviewed');
  console.log('[mode-audit] transaction, and never bulk-assign an ambiguous mode.');
  if (strict && issues.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error('[mode-audit] failed:', error.message);
  process.exitCode = 1;
}).finally(async () => {
  await closePool();
});
