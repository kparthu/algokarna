import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(path.resolve(__dirname, '..', '.env'), 'utf8');
const rawUrl = (envText.match(/^KARNA_DATABASE_URL=(.*)$/m)?.[1] || '').trim().replace(/^["']|["']$/g, '');
const testUrl = new URL(rawUrl);
testUrl.pathname = '/karna_rebuild_test';
process.env.KARNA_DATABASE_URL = testUrl.toString();

const { query } = await import('../src/db.js');
const { evaluateEntryGate } = await import('../src/services/risk.service.js');

test('re-entry cooldown blocks immediate entry after a stop exit', async () => {
  await query(`TRUNCATE users, sessions, app_settings, trade_decisions, orders, positions, trade_executions,
    trade_journal, risk_limits, risk_state, daily_performance, system_events, audit_logs, stop_modifications,
    risk_calculations, config_versions, strategy_versions, performance_snapshots, local_notifications
    RESTART IDENTITY CASCADE`);
  await query(`INSERT INTO users (username, display_name, role) VALUES ('operator','Operator','operator')`);
  await query(`INSERT INTO risk_limits (profile, allow_reentry_after_stop, reentry_cooldown_minutes) VALUES ('default', true, 3)`);

  const now = new Date('2026-12-24T06:00:00.000Z'); // 11:30 IST
  const decision = await query(`INSERT INTO trade_decisions (decision, mode, status) VALUES ('ENTER','paper','closed') RETURNING id`);
  await query(
    `INSERT INTO positions (decision_id, mode, symbol, option_type, quantity, entry_price, current_price,
                            stop_loss, target, status, exit_price, exit_reason, opened_at, closed_at)
     VALUES ($1,'paper','NIFTY29DEC2625250PE','PE',65,60,59,54,84,'CLOSED',54,'STOP_LOSS', $2, $3)`,
    [decision.rows[0].id, new Date(now.getTime() - 20 * 60_000).toISOString(), new Date(now.getTime() - 60_000).toISOString()],
  );

  const blocked = await evaluateEntryGate({ mode: 'paper', now });
  const blockedCheck = blocked.checks.find((c) => c.key === 'reentry_cooldown');
  assert.equal(blockedCheck.status, 'FAIL');
  assert.match(blockedCheck.detail, /wait 2 more minute/);

  await query(`UPDATE positions SET closed_at = $1`, [new Date(now.getTime() - 5 * 60_000).toISOString()]);
  const allowed = await evaluateEntryGate({ mode: 'paper', now });
  const allowedCheck = allowed.checks.find((c) => c.key === 'reentry_cooldown');
  assert.equal(allowedCheck.status, 'PASS');
});
