// Manual end-to-end test of the database restore flow against a dedicated copy database.
// It never connects to the live application database. It creates and drops:
//   - karna_restore_flow_test   (copy database under test)
//   - karna_restore_safety_check (scratch database used to prove the safety backup content)
// Run from the project root: node backend/tests/dbRestoreFlow.manual.mjs
import { readFileSync, readdirSync } from 'node:fs';
import { copyFile, mkdtemp, readFile, rm, writeFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..', '..');
const envText = readFileSync(path.join(root, 'backend', '.env'), 'utf8');
const rawUrl = (envText.match(/^KARNA_DATABASE_URL=(.*)$/m)?.[1] || '').trim().replace(/^["']|["']$/g, '');
if (!rawUrl) throw new Error('KARNA_DATABASE_URL missing in backend/.env');
const baseUrl = new URL(rawUrl);
const LIVE_DB = decodeURIComponent(baseUrl.pathname.replace(/^\//, ''));
const COPY_DB = 'karna_restore_flow_test';
const SCRATCH_DB = 'karna_restore_safety_check';

const copyUrl = new URL(baseUrl);
copyUrl.pathname = `/${COPY_DB}`;
const scratchUrl = new URL(baseUrl);
scratchUrl.pathname = `/${SCRATCH_DB}`;
const adminUrl = new URL(baseUrl);
adminUrl.pathname = '/postgres';

const backupDir = await mkdtemp(path.join(os.tmpdir(), 'karna-restore-test-'));
process.env.KARNA_DATABASE_URL = copyUrl.toString();
process.env.KARNA_BACKUP_DIR = backupDir;
// Do not let the restore flow start broker/feed work that needs external services.
process.env.KARNA_FEED_AUTOSTART = 'false';

const PG_BIN_CANDIDATES = [
  'C:\\Program Files\\PostgreSQL\\18\\bin',
  'C:\\Program Files\\PostgreSQL\\17\\bin',
  'C:\\Program Files\\PostgreSQL\\16\\bin',
];
async function resolveTool(name) {
  for (const dir of PG_BIN_CANDIDATES) {
    const candidate = path.join(dir, `${name}.exe`);
    try {
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {
      // try next
    }
  }
  return name;
}
function runTool(tool, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(tool, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += String(c); });
    child.stderr.on('data', (c) => { stderr += String(c); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
let checks = 0;
async function countSchedulerStarts(client) {
  const result = await client.query(`SELECT count(*)::int AS c FROM system_events WHERE message LIKE 'Schedulers started%'`);
  return result.rows[0].c;
}
function check(condition, message) {
  checks += 1;
  if (!condition) throw new Error(`CHECK FAILED: ${message}`);
  console.log(`  ok ${checks}: ${message}`);
}

const admin = new pg.Client({ connectionString: adminUrl.toString() });
let copyClient = null;
let server = null;
let closePool = null;
let stopSchedulers = null;
let waitForSchedulerIdle = null;
let releaseMaintenanceLock = null;
let getMaintenanceStatus = null;

async function dropDb(name) {
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
}

async function createDb(name) {
  await admin.query(`CREATE DATABASE "${name}"`);
}

async function dbState(client) {
  const marker = await client.query(`SELECT value #>> '{}' AS marker FROM app_settings WHERE key = 'restore_test_marker'`);
  const afterOnly = await client.query(`SELECT count(*)::int AS c FROM app_settings WHERE key = 'only_after_backup'`);
  const survive = await client.query(`SELECT count(*)::int AS c FROM app_settings WHERE key = 'should_survive'`);
  const rows = await client.query(`SELECT count(*)::int AS c FROM restore_test_data`);
  return {
    marker: marker.rows[0]?.marker ?? null,
    afterOnly: afterOnly.rows[0].c,
    survive: survive.rows[0].c,
    testRows: rows.rows[0].c,
  };
}

async function main() {
  console.log(`Source server: ${baseUrl.host}; copy database: ${COPY_DB}; live database is not used.`);
  if (LIVE_DB === COPY_DB || COPY_DB === SCRATCH_DB) throw new Error('Refusing to run: database name collision.');

  await admin.connect();
  await dropDb(COPY_DB);
  await dropDb(SCRATCH_DB);
  await createDb(COPY_DB);

  copyClient = new pg.Client({ connectionString: copyUrl.toString() });
  await copyClient.connect();

  // Build the copy database schema from the same migrations the app uses.
  const migrationsDir = path.join(root, 'backend', 'src', 'migrations');
  const files = readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    await copyClient.query(readFileSync(path.join(migrationsDir, file), 'utf8'));
  }
  console.log(`  applied ${files.length} migrations to ${COPY_DB}`);

  const operator = await copyClient.query(
    `INSERT INTO users (username, display_name, role) VALUES ('operator', 'Operator', 'operator') RETURNING id`,
  );
  const token = crypto.randomBytes(24).toString('hex');
  const csrf = crypto.randomBytes(18).toString('hex');
  await copyClient.query(
    `INSERT INTO sessions (user_id, token_hash, csrf_hash, auth_method, expires_at, last_seen_at)
     VALUES ($1, $2, $3, 'daily_code', now() + interval '1 hour', now())`,
    [operator.rows[0].id, sha256(token), sha256(csrf)],
  );
  await copyClient.query(
    `INSERT INTO app_settings (key, value) VALUES ('restore_test_marker', to_jsonb('backup_version'::text))`,
  );
  await copyClient.query(`CREATE TABLE restore_test_data (id serial PRIMARY KEY, payload text)`);
  await copyClient.query(
    `INSERT INTO restore_test_data (payload) SELECT repeat('x', 200) FROM generate_series(1, 150000)`,
  );
  const backupState = await dbState(copyClient);
  console.log(`  copy DB ready: marker=${backupState.marker}, rows=${backupState.testRows}`);

  const {
    createDatabaseBackup, verifyDatabaseBackup, restoreDatabaseBackup,
  } = await import('../src/services/dbBackup.service.js');
  const {
    getMaintenanceStatus: readMaintenanceStatus, releaseMaintenanceLock: release,
    acquireMaintenanceLock, beginGuardedTask, waitForGuardedTasks,
  } = await import('../src/services/maintenance.service.js');
  releaseMaintenanceLock = release;
  getMaintenanceStatus = readMaintenanceStatus;
  const { finalizeBuilder } = await import('../src/services/market/tick.service.js');
  const { createApp } = await import('../src/app.js');
  const { closePool: close } = await import('../src/db.js');
  closePool = close;
  const scheduler = await import('../src/services/scheduler.service.js');
  stopSchedulers = scheduler.stopSchedulers;
  waitForSchedulerIdle = scheduler.waitForSchedulerIdle;

  server = http.createServer(createApp());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const apiBase = `http://127.0.0.1:${server.address().port}`;
  const cookie = `karna_session=${token}; karna_csrf=${csrf}`;
  async function api(pathname, { method = 'GET', body, sendCsrf = false } = {}) {
    const headers = { cookie };
    if (sendCsrf) headers['x-csrf-token'] = csrf;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${apiBase}${pathname}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const json = await res.json().catch(() => null);
    return { status: res.status, body: json };
  }

  // 1. Verify backup.
  console.log('\n[1] Backup and verify');
  const created = await createDatabaseBackup();
  const goodFile = created.file;
  const verified = await verifyDatabaseBackup(goodFile);
  check(verified.ok === true && verified.tables > 0 && verified.table_data > 0, `verifyDatabaseBackup accepts ${goodFile} (${verified.tables} tables, ${verified.table_data} table data entries)`);
  check((await stat(path.join(backupDir, goodFile))).size > 0, 'backup file is stored in the isolated backup folder');

  // Change current data so the restore must replace it.
  await copyClient.query(`UPDATE app_settings SET value = to_jsonb('changed_after_backup'::text) WHERE key = 'restore_test_marker'`);
  await copyClient.query(`INSERT INTO app_settings (key, value) VALUES ('only_after_backup', to_jsonb('yes'::text))`);
  const beforeRestore = await dbState(copyClient);
  check(beforeRestore.marker === 'changed_after_backup' && beforeRestore.afterOnly === 1, 'copy DB now holds changed data that differs from the backup');

  console.log('\n[1b] Maintenance checks for market timers and candle finalization');
  const candleCountBefore = (await copyClient.query(`SELECT count(*)::int AS c FROM candles`)).rows[0].c;
  const bucketTs = new Date('2026-12-29T05:00:00.000Z');
  const builder = {
    instrumentToken: 99926000,
    interval: 'FIVE_MINUTE',
    ts: bucketTs,
    open: 100, high: 105, low: 99, close: 104, volume: 1000, openInterest: 5000,
    firstTickAt: bucketTs.toISOString(),
    lastTickAt: new Date(bucketTs.getTime() + 5 * 60_000 - 5_000).toISOString(),
  };
  acquireMaintenanceLock({ reason: 'test_candle_finalize' });
  let finalizeResult;
  try {
    finalizeResult = await finalizeBuilder(builder);
  } finally {
    releaseMaintenanceLock();
  }
  const candleCountAfter = (await copyClient.query(`SELECT count(*)::int AS c FROM candles`)).rows[0].c;
  check(finalizeResult === false && candleCountAfter === candleCountBefore, 'finalizeBuilder refuses to write a candle while maintenance is active');

  const doneGuarded = beginGuardedTask();
  const waitStarted = Date.now();
  const guardTimer = setTimeout(() => doneGuarded(), 250);
  const waited = await waitForGuardedTasks(3000);
  clearTimeout(guardTimer);
  check(waited === true && Date.now() - waitStarted >= 200, 'waitForGuardedTasks waits for an in-flight guarded task to finish');

  // 2. Full restore through the real HTTP route, with progress and maintenance checks.
  console.log('\n[2] Full restore through POST /api/system/db-restore');
  // Simulate a market timer write that is already in flight when restore starts.
  // The restore route must wait for it, so the safety backup must include its row.
  const doneInflight = beginGuardedTask();
  const inflightTask = (async () => {
    try {
      await sleep(400);
      await copyClient.query(
        `INSERT INTO app_settings (key, value) VALUES ('inflight_market_write', to_jsonb('yes'::text))`,
      );
    } finally {
      doneInflight();
    }
  })();
  const seenStages = new Set();
  let blockedWritePromise = null;
  let statusDuringMaintenancePromise = null;
  let restoringStatusPromise = null;
  let restoreDone = false;
  const restorePromise = api('/api/system/db-restore', {
    method: 'POST',
    body: { file: goodFile, confirm: 'RESTORE DATABASE' },
    sendCsrf: true,
  }).finally(() => { restoreDone = true; });

  const started = Date.now();
  while (!restoreDone) {
    const maintenance = getMaintenanceStatus();
    if (maintenance.active) {
      const stage = maintenance.progress?.stage;
      if (stage) seenStages.add(stage);
      if (stage === 'saving_safety' && !statusDuringMaintenancePromise) {
        statusDuringMaintenancePromise = api('/api/system/db-restore/status');
      }
      if (stage === 'restoring' && !blockedWritePromise) {
        // A real write route, sent while the restore transaction is running.
        blockedWritePromise = api('/api/system/db-backup', { method: 'POST', sendCsrf: true });
        // Progress polling must not block on the session table while it is being replaced.
        restoringStatusPromise = fetch(`${apiBase}/api/system/db-restore/status`)
          .then(async (res) => ({ status: res.status, body: await res.json().catch(() => null) }));
      }
    }
    await sleep(3);
  }
  check(Date.now() - started < 60_000, 'restore finished within the time limit');
  const restoreResponse = await restorePromise;
  const statusDuringMaintenance = statusDuringMaintenancePromise ? await statusDuringMaintenancePromise : null;
  const restoringStatus = restoringStatusPromise ? await restoringStatusPromise : null;
  const blockedWrite = blockedWritePromise ? await blockedWritePromise : null;

  check(restoreResponse.status === 200 && restoreResponse.body?.ok === true, `restore endpoint returned 200 ok (restored ${restoreResponse.body?.restored_file})`);
  check(seenStages.has('verifying'), `progress reached verifying (seen: ${[...seenStages].join(', ')})`);
  check(seenStages.has('saving_safety'), 'progress reached saving_safety');
  check(seenStages.has('restoring'), 'progress reached restoring');
  check(
    statusDuringMaintenance?.status === 200
      && statusDuringMaintenance.body?.maintenance?.active === true
      && typeof statusDuringMaintenance.body?.maintenance?.progress?.stage === 'string',
    `GET /api/system/db-restore/status reports active maintenance and a progress stage (${statusDuringMaintenance?.body?.maintenance?.progress?.stage})`,
  );
  check(
    restoringStatus?.status === 200
      && restoringStatus.body?.maintenance?.active === true
      && typeof restoringStatus.body?.maintenance?.progress?.stage === 'string',
    `progress status answers during the restoring stage without a session lookup (${restoringStatus?.body?.maintenance?.progress?.stage})`,
  );
  check(blockedWrite?.status === 503, `write request during restore is blocked with 503 (got ${blockedWrite?.status})`);
  check(
    typeof blockedWrite?.body?.detail === 'string' && /maintenance/i.test(blockedWrite.body.detail),
    `blocked write explains that maintenance is in progress: "${blockedWrite?.body?.detail}"`,
  );

  // 3. Data replaced, safety backup saved.
  console.log('\n[3] Restored data and safety backup');
  const afterRestore = await dbState(copyClient);
  check(afterRestore.marker === 'backup_version' && afterRestore.afterOnly === 0, 'restore replaced the current data with the backup data');
  check(afterRestore.testRows === backupState.testRows, `restored row count matches the backup (${afterRestore.testRows})`);
  const auditRow = await copyClient.query(
    `SELECT count(*)::int AS c FROM audit_logs WHERE action = 'db_restore' AND entity_id = $1`, [goodFile],
  );
  check(auditRow.rows[0].c === 1, 'restore is recorded in audit_logs');

  const safetyFile = restoreResponse.body.safety_backup;
  check(typeof safetyFile === 'string' && /-pre-restore\.dump$/.test(safetyFile), `response names the safety backup: ${safetyFile}`);
  const safetyFiles = (await readdir(backupDir)).filter((name) => /-pre-restore\.dump$/.test(name));
  check(safetyFiles.includes(safetyFile), 'safety backup file exists');
  const safetyVerified = await verifyDatabaseBackup(safetyFile);
  check(safetyVerified.ok === true, 'safety backup passes pg_restore --list verification');

  // Prove the safety backup holds the pre-restore (changed) state by restoring it into a scratch DB.
  await createDb(SCRATCH_DB);
  const scratchClient = new pg.Client({ connectionString: scratchUrl.toString() });
  await scratchClient.connect();
  const pgRestore = await resolveTool('pg_restore');
  const safetyRestore = await runTool(pgRestore, [
    '-h', baseUrl.hostname, '-p', baseUrl.port || '5432', '-U', decodeURIComponent(baseUrl.username),
    '-d', SCRATCH_DB, '--no-owner', '--no-privileges', path.join(backupDir, safetyFile),
  ]);
  check(safetyRestore.code === 0, `safety backup restores into a scratch database${safetyRestore.stderr.trim() ? ` (${safetyRestore.stderr.trim()})` : ''}`);
  const safetyState = await dbState(scratchClient);
  check(safetyState.marker === 'changed_after_backup' && safetyState.afterOnly === 1, 'safety backup contains the exact pre-restore data');
  const inflightRow = await scratchClient.query(`SELECT count(*)::int AS c FROM app_settings WHERE key = 'inflight_market_write'`);
  check(inflightRow.rows[0].c === 1, 'restore waited for the in-flight market write before saving the safety backup');
  await scratchClient.end();
  await inflightTask;

  const statusAfter = await api('/api/system/db-restore/status');
  check(statusAfter.status === 200 && statusAfter.body?.maintenance?.active === false, 'maintenance lock is released after the restore');
  const probeUnlocked = await api('/api/system/db-backup', { method: 'POST' }); // no CSRF token
  check(probeUnlocked.status === 403, `writes are no longer blocked by maintenance (write route reached CSRF check: ${probeUnlocked.status})`);
  await sleep(300);
  const schedulerEventsAfterSuccess = await countSchedulerStarts(copyClient);
  check(schedulerEventsAfterSuccess >= 1, `schedulers were restarted after the successful restore (${schedulerEventsAfterSuccess} start event)`);

  // 4. Rollback when the restore fails.
  console.log('\n[4] Rollback on restore failure');
  await copyClient.query(`UPDATE app_settings SET value = to_jsonb('before_failed_restore'::text) WHERE key = 'restore_test_marker'`);
  await copyClient.query(`INSERT INTO app_settings (key, value) VALUES ('should_survive', to_jsonb('yes'::text))`);
  const beforeFailure = await dbState(copyClient);

  // Corrupt data bytes in the middle of a copy of the good archive. The TOC at the end stays
  // readable, so verification passes, but pg_restore must fail while reading table data.
  const original = await readFile(path.join(backupDir, goodFile));
  const corruptFile = 'karna-corrupt.dump';
  let corruptReady = false;
  for (const fraction of [0.4, 0.6, 0.25, 0.75, 0.85]) {
    const buffer = Buffer.from(original);
    const offset = Math.floor(buffer.length * fraction);
    for (let i = 0; i < 1024 && offset + i < buffer.length - 2048; i += 1) buffer[offset + i] ^= 0xff;
    await writeFile(path.join(backupDir, corruptFile), buffer);
    try {
      const corruptVerify = await verifyDatabaseBackup(corruptFile);
      if (corruptVerify.ok) {
        corruptReady = true;
        console.log(`  corrupted archive still passes verification --list (data bytes at ${Math.round(fraction * 100)}%)`);
        break;
      }
    } catch {
      // Corruption hit the TOC; try another offset.
    }
  }
  check(corruptReady === true, 'prepared a corrupt archive that passes verification but fails during restore');

  const failed = await api('/api/system/db-restore', {
    method: 'POST',
    body: { file: corruptFile, confirm: 'RESTORE DATABASE' },
    sendCsrf: true,
  });
  check(failed.status === 500, `restore endpoint reports failure with 500 (got ${failed.status})`);
  check(
    typeof failed.body?.detail === 'string' && /rolled back|not replaced/i.test(failed.body.detail),
    `failure message states the transaction was rolled back: "${failed.body?.detail?.slice(0, 180)}"`,
  );

  const afterFailure = await dbState(copyClient);
  check(afterFailure.marker === 'before_failed_restore' && afterFailure.survive === 1, 'failed restore rolled back: current data is unchanged');
  check(afterFailure.testRows === beforeFailure.testRows, `failed restore rolled back: row count is unchanged (${afterFailure.testRows})`);

  const statusAfterFailure = await api('/api/system/db-restore/status');
  check(statusAfterFailure.status === 200 && statusAfterFailure.body?.maintenance?.active === false, 'maintenance lock is released after a failed restore');
  const probeAfterFailure = await api('/api/system/db-backup', { method: 'POST' }); // no CSRF token
  check(probeAfterFailure.status === 403, `writes are allowed again after a failed restore (write route reached CSRF check: ${probeAfterFailure.status})`);
  await sleep(300);
  const schedulerEventsAfterFailure = await countSchedulerStarts(copyClient);
  check(schedulerEventsAfterFailure > schedulerEventsAfterSuccess, `schedulers were restarted after the failed restore (${schedulerEventsAfterSuccess} -> ${schedulerEventsAfterFailure} start events)`);

  // 5. Setup failure (backup verification) must also release the lock and restart schedulers.
  console.log('\n[5] Lock release after a setup failure');
  const missing = await api('/api/system/db-restore', {
    method: 'POST',
    body: { file: 'karna-missing.dump', confirm: 'RESTORE DATABASE' },
    sendCsrf: true,
  });
  check(missing.status === 404, `restore of a missing file fails at verification with 404 (got ${missing.status})`);
  const statusAfterSetupFailure = await api('/api/system/db-restore/status');
  check(statusAfterSetupFailure.status === 200 && statusAfterSetupFailure.body?.maintenance?.active === false, 'maintenance lock is released after a setup failure');
  const stateAfterSetupFailure = await dbState(copyClient);
  check(stateAfterSetupFailure.marker === 'before_failed_restore' && stateAfterSetupFailure.survive === 1, 'setup failure leaves current data unchanged');
  await sleep(300);
  const schedulerEventsAfterSetupFailure = await countSchedulerStarts(copyClient);
  check(schedulerEventsAfterSetupFailure > schedulerEventsAfterFailure, `schedulers were restarted after the setup failure (${schedulerEventsAfterFailure} -> ${schedulerEventsAfterSetupFailure} start events)`);

  console.log(`\nAll ${checks} checks passed against ${COPY_DB}.`);
}

try {
  await main();
} catch (error) {
  console.error('\nTEST FAILED:', error.message);
  try {
    console.error('maintenance status:', JSON.stringify(getMaintenanceStatus?.() ?? null));
  } catch {
    // ignore
  }
  process.exitCode = 1;
} finally {
  try {
    if (releaseMaintenanceLock && getMaintenanceStatus?.()?.active) releaseMaintenanceLock();
  } catch {
    // ignore
  }
  try {
    if (stopSchedulers) stopSchedulers();
    if (waitForSchedulerIdle) await waitForSchedulerIdle(2000);
  } catch {
    // ignore
  }
  if (server) await new Promise((resolve) => server.close(resolve));
  if (copyClient) await copyClient.end().catch(() => {});
  if (closePool) await closePool().catch(() => {});
  try {
    await dropDb(COPY_DB);
    await dropDb(SCRATCH_DB);
  } catch (error) {
    console.error(`cleanup: could not drop test databases: ${error.message}`);
  }
  await admin.end().catch(() => {});
  await rm(backupDir, { recursive: true, force: true }).catch(() => {});
}

