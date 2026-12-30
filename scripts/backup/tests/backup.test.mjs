// Automated integration tests for scripts/backup/karna-backup.mjs.
// Runs against a throw-away PostgreSQL 18 cluster in the OS temp folder.
// The live K.A.R.N.A. database (port 5433) is never touched.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, '..', 'karna-backup.mjs');
const PG_BIN = process.env.KARNA_PG_BIN || 'C:/Program Files/PostgreSQL/18/bin';
const pg = (name) => path.join(PG_BIN, `${name}.exe`);
const MIB = 1024 * 1024;
const MAX_FILE_BYTES = 85 * MIB;
const DATABASE = 'karna_test';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'karna-backup-test-'));
const DATA = path.join(ROOT, 'data');
const REPO = path.join(ROOT, 'repo');
const state = { ports: {}, full1: null, inc1: null, inc2: null, full2: null, inc3: null, inc4: null, expectedRows: 0 };
const clusters = [];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function run(command, args, { env = {}, allowFailure = false } = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    maxBuffer: 64 * MIB,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !allowFailure) {
    throw new Error(`${path.basename(command)} ${args.join(' ')} failed (${result.status}): ${result.stderr || result.stdout}`);
  }
  return result;
}

function cli(args, { allowFailure = false, env = {} } = {}) {
  const result = run(process.execPath, [CLI, ...args], { env, allowFailure });
  let json = null;
  if (result.stdout.trim().startsWith('{') || result.stdout.trim().startsWith('[')) {
    try { json = JSON.parse(result.stdout); } catch { json = null; }
  }
  return { ...result, json };
}

function psql(port, sql, { db = DATABASE, user = 'postgres', allowFailure = false, password = null } = {}) {
  const env = password ? { PGPASSWORD: password } : {};
  const args = ['-h', '127.0.0.1', '-p', String(port), '-U', user, '-d', db, '-v', 'ON_ERROR_STOP=1', '-At', '-c', sql];
  return run(pg('psql'), args, { env, allowFailure }).stdout.trim();
}

function initCluster(dataDir, port, repo, extra = '') {
  run(pg('initdb'), ['-D', dataDir, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--no-locale']);
  const cliPosix = CLI.replace(/\\/g, '/');
  const repoPosix = repo.replace(/\\/g, '/');
  fs.appendFileSync(path.join(dataDir, 'postgresql.conf'), [
    '',
    `port = ${port}`,
    "listen_addresses = '127.0.0.1'",
    'archive_mode = on',
    `archive_command = 'node "${cliPosix}" wal-push --repo "${repoPosix}" --wal-path "%p" --wal-file "%f"'`,
    'summarize_wal = on',
    'max_wal_senders = 4',
    'logging_collector = off',
    extra,
    '',
  ].join('\n'));
}

function startCluster(dataDir, logFile) {
  // stdio must be ignored: the postgres server inherits these handles and a
  // piped spawnSync would wait forever for the background server to close them.
  const result = spawnSync(pg('pg_ctl'), ['start', '-D', dataDir, '-l', logFile, '-w'], { stdio: 'ignore', windowsHide: true });
  if (result.status !== 0) throw new Error(`pg_ctl start failed for ${dataDir} (exit ${result.status}); see ${logFile}`);
  clusters.push(dataDir);
}

function stopCluster(dataDir) {
  spawnSync(pg('pg_ctl'), ['stop', '-D', dataDir, '-m', 'fast', '-w'], { stdio: 'ignore', windowsHide: true });
}

function readManifest(repo = REPO) {
  return JSON.parse(fs.readFileSync(path.join(repo, 'manifest.json'), 'utf8'));
}

async function waitForWal(segment, repo = REPO, timeoutMs = 30000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const manifest = readManifest(repo);
      if (manifest.wal_archives.some((entry) => entry.name === segment)) return;
    } catch { /* manifest may be mid-rename */ }
    await sleep(150);
  }
  throw new Error(`Timed out waiting for WAL segment ${segment} to be archived in ${repo}`);
}

async function switchWal(port, repo = REPO) {
  const segment = psql(port, 'SELECT pg_walfile_name(pg_current_wal_lsn())');
  psql(port, 'SELECT pg_switch_wal()');
  await waitForWal(segment, repo);
  await sleep(200);
  return segment;
}

function waitPromoted(port, timeoutMs = 30000) {
  const started = Date.now();
  for (;;) {
    const result = run(pg('psql'), ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-d', DATABASE, '-At', '-c', 'SELECT NOT pg_is_in_recovery()'], { allowFailure: true });
    if (result.status === 0 && result.stdout.trim() === 't') return;
    if (Date.now() - started > timeoutMs) {
      throw new Error(`Restored cluster on port ${port} did not finish recovery: ${result.stderr}`);
    }
    spawnSync(process.execPath, ['-e', 'setTimeout(()=>{}, 200)']);
  }
}

function backupArgs(port, type, extra = []) {
  return ['backup', '--repo', REPO, '--host', '127.0.0.1', '--port', String(port), '--user', 'postgres', '--database', DATABASE, '--type', type, ...extra];
}

function copyRepo(name) {
  const target = path.join(ROOT, name);
  fs.cpSync(REPO, target, { recursive: true });
  return target;
}

function flipByte(file) {
  const data = fs.readFileSync(file);
  const index = Math.floor(data.length / 2);
  data[index] ^= 0xff;
  fs.writeFileSync(file, data);
}

before(async () => {
  console.error(`[backup-test] temp root: ${ROOT}`);
  const ports = {
    source: await freePort(),
    chain: await freePort(),
    pitr: await freePort(),
    split: await freePort(),
    migration: await freePort(),
  };
  state.ports = ports;
  fs.mkdirSync(ROOT, { recursive: true });
  initCluster(DATA, ports.source, REPO);
  startCluster(DATA, path.join(ROOT, 'source.log'));
  run(pg('createdb'), ['-h', '127.0.0.1', '-p', String(ports.source), '-U', 'postgres', DATABASE]);
  psql(ports.source, `
    CREATE ROLE karna_app_test LOGIN PASSWORD 'testpass';
    CREATE TABLE public.items (id serial PRIMARY KEY, name text NOT NULL, qty int NOT NULL DEFAULT 0);
    INSERT INTO public.items (name, qty) SELECT 'seed-' || g, g FROM generate_series(1, 20) g;
    GRANT SELECT ON public.items TO karna_app_test;
  `);
  state.expectedRows = 20;
  await switchWal(ports.source);
});

after(async () => {
  for (const dir of clusters) stopCluster(dir);
  // Best-effort cleanup; leave diagnostics if KARNA_KEEP_TEST_DATA is set.
  if (!process.env.KARNA_KEEP_TEST_DATA) {
    await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => {});
  } else {
    console.error(`[backup-test] kept temp root: ${ROOT}`);
  }
});

test('initial full backup is recorded with manifest, checksums, size cap and monitoring', async () => {
  const { source } = state.ports;
  const res = cli(backupArgs(source, 'full'));
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.json.ok, true);
  const backup = res.json.backup;
  state.full1 = backup.id;
  assert.equal(backup.type, 'full');
  assert.equal(backup.parent_id, null);
  assert.match(backup.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(backup.chunks.length >= 1);
  assert.ok(backup.max_chunk_bytes <= MAX_FILE_BYTES);
  for (const chunk of backup.chunks) {
    const full = path.join(REPO, chunk.file);
    assert.ok(fs.existsSync(full), `chunk exists: ${chunk.file}`);
    assert.ok(fs.statSync(full).size <= MAX_FILE_BYTES, 'chunk below 90 MB');
    assert.equal(fs.statSync(full).size, chunk.size);
    assert.match(chunk.sha256, /^[0-9a-f]{64}$/);
  }
  assert.equal(backup.chunk_count, backup.chunks.length);
  assert.ok(fs.existsSync(path.join(REPO, backup.backup_manifest)));
  const manifest = readManifest();
  assert.ok(manifest.backups.some((b) => b.id === backup.id));
  assert.ok(manifest.wal_archives.some((w) => /^[0-9A-F]{24}$/.test(w.name)));
  assert.ok(manifest.wal_archives.every((w) => w.sha256 && w.size <= MAX_FILE_BYTES));

  const verify = cli(['verify', '--repo', REPO]);
  assert.equal(verify.status, 0, verify.stderr);
  assert.equal(verify.json.ok, true);

  const monitor = cli(['monitor', '--repo', REPO]);
  assert.equal(monitor.status, 0, monitor.stdout);
  assert.equal(monitor.json.ok, true);
  assert.equal(monitor.json.latest_backup.id, backup.id);
  assert.ok(monitor.json.largest_chunk_bytes <= MAX_FILE_BYTES);
  assert.ok(monitor.json.total_storage_bytes > 0);
  assert.ok(monitor.json.disk_free_bytes > 0);
});

test('daily incremental chain survives multiple missed backup days and restores completely', async () => {
  const { source, chain } = state.ports;
  psql(source, `INSERT INTO public.items (name, qty) SELECT 'inc1-' || g, g FROM generate_series(1, 300) g;`);
  state.expectedRows += 300;
  await switchWal(source);
  const incRes = cli(backupArgs(source, 'incremental'));
  assert.equal(incRes.status, 0, incRes.stderr);
  state.inc1 = incRes.json.backup.id;
  assert.equal(incRes.json.backup.type, 'incremental');
  assert.equal(incRes.json.backup.parent_id, state.full1);
  assert.ok(incRes.json.backup.total_bytes < 20 * MIB, 'incremental is smaller than a full dump');

  psql(source, `INSERT INTO public.items (name, qty) SELECT 'inc2-' || g, g FROM generate_series(1, 50) g;`);
  state.expectedRows += 50;
  await switchWal(source);

  // Two distinct calendar days without any backup: detected as missing dates,
  // while WAL continuity is unaffected.
  const status = cli(['status', '--repo', REPO, '--as-of', new Date(Date.now() + 3 * 86400_000).toISOString().slice(0, 10)]);
  assert.equal(status.status, 0, status.stderr);
  assert.ok(status.json.missing_dates.length >= 3, `expected missed dates, got ${status.json.missing_dates}`);
  assert.ok(status.json.missing_dates.includes(new Date(Date.now() + 86400_000).toISOString().slice(0, 10)));

  const inc2Res = cli(backupArgs(source, 'incremental'));
  assert.equal(inc2Res.status, 0, inc2Res.stderr);
  state.inc2 = inc2Res.json.backup.id;
  assert.equal(inc2Res.json.backup.parent_id, state.inc1);
  assert.equal(inc2Res.json.backup.type, 'incremental');

  const verify = cli(['verify', '--repo', REPO]);
  assert.equal(verify.status, 0, verify.stdout);

  const target = path.join(ROOT, 'restore-chain');
  const restore = cli(['restore', '--repo', REPO, '--backup', state.inc2, '--target-dir', target, '--port', String(chain)]);
  assert.equal(restore.status, 0, restore.stderr);
  assert.deepEqual(restore.json.chain.map((c) => c.id), [state.full1, state.inc1, state.inc2]);
  startCluster(target, path.join(ROOT, 'restore-chain.log'));
  waitPromoted(chain);
  assert.equal(Number(psql(chain, 'SELECT count(*) FROM public.items')), state.expectedRows);
  stopCluster(target);
});

test('corrupted chunk, corrupted WAL and missing WAL are detected before restore', async () => {
  // Corrupted chunk.
  const corruptRepo = copyRepo('repo-corrupt-chunk');
  const full = readManifest(corruptRepo).backups.find((b) => b.id === state.full1);
  flipByte(path.join(corruptRepo, full.chunks[0].file));
  const verify = cli(['verify', '--repo', corruptRepo], { allowFailure: true });
  assert.notEqual(verify.status, 0);
  assert.match(verify.json.errors.join('\n'), /checksum mismatch/i);
  const monitor = cli(['monitor', '--repo', corruptRepo], { allowFailure: true });
  assert.notEqual(monitor.status, 0);
  assert.ok(monitor.json.issues.some((issue) => issue.code === 'backup_corrupt'));
  const failedTarget = path.join(ROOT, 'restore-corrupt');
  const restore = cli(['restore', '--repo', corruptRepo, '--backup', state.inc2, '--target-dir', failedTarget], { allowFailure: true });
  assert.notEqual(restore.status, 0);
  assert.match(restore.stderr, /Integrity check failed before restore/i);
  assert.ok(!fs.existsSync(failedTarget) || fs.readdirSync(failedTarget).length === 0);

  // Corrupted WAL segment.
  const corruptWalRepo = copyRepo('repo-corrupt-wal');
  const walManifest = readManifest(corruptWalRepo);
  const segments = walManifest.wal_archives.filter((w) => /^[0-9A-F]{24}$/.test(w.name)).map((w) => w.name).sort();
  flipByte(path.join(corruptWalRepo, 'wal', segments[segments.length - 1]));
  const walVerify = cli(['verify', '--repo', corruptWalRepo], { allowFailure: true });
  assert.notEqual(walVerify.status, 0);
  assert.match(walVerify.json.errors.join('\n'), /WAL checksum mismatch/i);

  // Missing WAL file, then missing WAL manifest entry (gap).
  const missingWalRepo = copyRepo('repo-missing-wal');
  const manifest = readManifest(missingWalRepo);
  const names = manifest.wal_archives.filter((w) => /^[0-9A-F]{24}$/.test(w.name)).map((w) => w.name).sort();
  assert.ok(names.length >= 3, 'need at least three WAL segments for a gap test');
  const victim = names[Math.floor((names.length - 1) / 2)];
  fs.rmSync(path.join(missingWalRepo, 'wal', victim));
  const missingVerify = cli(['verify', '--repo', missingWalRepo], { allowFailure: true });
  assert.notEqual(missingVerify.status, 0);
  assert.match(missingVerify.json.errors.join('\n'), new RegExp(`WAL archive file missing: ${victim}`));
  const edited = readManifest(missingWalRepo);
  edited.wal_archives = edited.wal_archives.filter((w) => w.name !== victim);
  fs.writeFileSync(path.join(missingWalRepo, 'manifest.json'), `${JSON.stringify(edited, null, 2)}\n`);
  const gapVerify = cli(['verify', '--repo', missingWalRepo], { allowFailure: true });
  assert.notEqual(gapVerify.status, 0);
  assert.ok(gapVerify.json.errors.some((e) => /wal_gap|Missing WAL segment/i.test(e)), gapVerify.json.errors.join('\n'));
});

test('point-in-time recovery restores up to a specific timestamp and records the restore test', async () => {
  const { source, pitr } = state.ports;
  psql(source, `INSERT INTO public.items (name, qty) VALUES ('marker_before', 1);`);
  const targetTime = psql(source, `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'`);
  await sleep(1500);
  psql(source, `INSERT INTO public.items (name, qty) VALUES ('marker_after', 1);`);
  await switchWal(source);

  const target = path.join(ROOT, 'restore-pitr');
  const restore = cli(['restore', '--repo', REPO, '--backup', state.full1, '--target-time', targetTime, '--target-dir', target, '--port', String(pitr), '--record-test']);
  assert.equal(restore.status, 0, restore.stderr);
  assert.equal(restore.json.target_time, targetTime);
  assert.deepEqual(restore.json.chain.map((c) => c.id), [state.full1]);
  startCluster(target, path.join(ROOT, 'restore-pitr.log'));
  waitPromoted(pitr);
  assert.equal(Number(psql(pitr, `SELECT count(*) FROM public.items WHERE name = 'marker_before'`)), 1);
  assert.equal(Number(psql(pitr, `SELECT count(*) FROM public.items WHERE name = 'marker_after'`)), 0);
  assert.equal(Number(psql(pitr, 'SELECT count(*) FROM public.items')), state.expectedRows + 1);
  stopCluster(target);
  const manifest = readManifest();
  assert.equal(manifest.last_restore_test.ok, true);
  assert.equal(manifest.last_restore_test.backup_id, state.full1);
  state.expectedRows += 2; // marker_before + marker_after now part of the source database
});

test('retention cleanup removes expired chains and obsolete WAL while keeping ancestors', async () => {
  const { source } = state.ports;
  const full2 = cli(backupArgs(source, 'full'));
  assert.equal(full2.status, 0, full2.stderr);
  state.full2 = full2.json.backup.id;
  psql(source, `INSERT INTO public.items (name, qty) SELECT 'inc3-' || g, g FROM generate_series(1, 10) g;`);
  state.expectedRows += 10;
  await switchWal(source);
  const inc3 = cli(backupArgs(source, 'incremental'));
  assert.equal(inc3.status, 0, inc3.stderr);
  state.inc3 = inc3.json.backup.id;
  assert.equal(inc3.json.backup.parent_id, state.full2);

  const retentionRepo = copyRepo('repo-retention');
  const before = readManifest(retentionRepo);
  const oldSegments = before.wal_archives.filter((w) => /^[0-9A-F]{24}$/.test(w.name)).map((w) => w.name);
  const prune = cli(['prune', '--repo', retentionRepo, '--retention-days', '0']);
  assert.equal(prune.status, 0, prune.stderr);
  const removed = prune.json.removed_backups;
  assert.ok(removed.includes(state.full1));
  assert.ok(removed.includes(state.inc1));
  assert.ok(removed.includes(state.inc2));
  assert.ok(!removed.includes(state.full2));
  assert.ok(!removed.includes(state.inc3));
  assert.ok(!fs.existsSync(path.join(retentionRepo, 'backups', state.full1)));
  assert.ok(fs.existsSync(path.join(retentionRepo, 'backups', state.full2)));
  assert.ok(fs.existsSync(path.join(retentionRepo, 'backups', state.inc3)));
  const afterManifest = readManifest(retentionRepo);
  assert.deepEqual(afterManifest.backups.map((b) => b.id).sort(), [state.full2, state.inc3].sort());
  // WAL segments older than the oldest retained backup start are removed.
  const keptWal = afterManifest.wal_archives.filter((w) => /^[0-9A-F]{24}$/.test(w.name)).map((w) => w.name);
  assert.ok(keptWal.length < oldSegments.length, 'old WAL should be pruned');
  assert.ok(afterManifest.last_retention.removed_backups.length === 3);
  assert.ok(afterManifest.last_retention.removed_wal.length > 0);
  const verify = cli(['verify', '--repo', retentionRepo]);
  assert.equal(verify.status, 0, verify.stdout);
});

test('deep verification validates an incremental chain', async () => {
  const deep = cli(['verify', '--repo', REPO, '--backup', state.inc3, '--deep']);
  assert.equal(deep.status, 0, deep.stdout);
  assert.equal(deep.json.ok, true);
});

test('failed backup jobs retry, record failures without fake backups, then recover', async () => {
  const { source } = state.ports;
  const backupsBefore = readManifest().backups.length;
  const closedPort = await freePort();
  const failed = cli(backupArgs(closedPort, 'incremental', ['--retries', '1', '--retry-delay-ms', '10']), { allowFailure: true });
  assert.notEqual(failed.status, 0);
  let manifest = readManifest();
  assert.equal(manifest.backups.length, backupsBefore, 'no fake backup record for a failed job');
  assert.equal(manifest.failed_jobs.length, 2, 'both attempts are recorded');
  assert.deepEqual(manifest.failed_jobs.map((j) => j.attempt).sort(), [1, 2]);
  assert.ok(manifest.failed_jobs.every((j) => j.error && j.failed_at && j.date));
  const monitorFailed = cli(['monitor', '--repo', REPO], { allowFailure: true });
  assert.notEqual(monitorFailed.status, 0);
  assert.ok(monitorFailed.json.issues.some((issue) => issue.code === 'backup_failed'));

  // The source cluster was never touched by the failed job; next run succeeds.
  psql(source, `INSERT INTO public.items (name, qty) SELECT 'inc4-' || g, g FROM generate_series(1, 5) g;`);
  state.expectedRows += 5;
  await switchWal(source);
  const ok = cli(backupArgs(source, 'incremental'));
  assert.equal(ok.status, 0, ok.stderr);
  state.inc4 = ok.json.backup.id;
  assert.equal(ok.json.backup.parent_id, state.inc3);
  manifest = readManifest();
  assert.equal(manifest.backups.length, backupsBefore + 1);
  assert.equal(manifest.failed_jobs.length, 0, 'successful job clears its failed attempts');
  const monitorOk = cli(['monitor', '--repo', REPO]);
  assert.equal(monitorOk.status, 0, monitorOk.stdout);
  assert.equal(monitorOk.json.ok, true);
});

test('WAL archive failures are recorded and reported by monitoring', async () => {
  const walFailRepo = copyRepo('repo-wal-failure');
  const bad = cli(['wal-push', '--repo', walFailRepo, '--wal-file', 'NOT_A_WAL_FILE', '--wal-path', path.join(ROOT, 'does-not-exist')], { allowFailure: true });
  assert.notEqual(bad.status, 0);
  const manifest = readManifest(walFailRepo);
  assert.equal(manifest.wal_failures.length, 1);
  assert.match(manifest.wal_failures[0].error, /Invalid WAL file name/i);
  const monitor = cli(['monitor', '--repo', walFailRepo], { allowFailure: true });
  assert.notEqual(monitor.status, 0);
  assert.ok(monitor.json.issues.some((issue) => issue.code === 'wal_archive_failures'));
});

test('monitor reports missing backup dates and low disk space', async () => {
  const { source } = state.ports;
  void source;
  const asOf = new Date(Date.now() + 3 * 86400_000).toISOString().slice(0, 10);
  const missing = cli(['monitor', '--repo', REPO, '--as-of', asOf], { allowFailure: true });
  assert.notEqual(missing.status, 0);
  assert.ok(missing.json.issues.some((issue) => issue.code === 'missing_backup_dates'));
  const lowDisk = cli(['monitor', '--repo', REPO, '--min-free-bytes', '999999999999999999'], { allowFailure: true });
  assert.notEqual(lowDisk.status, 0);
  assert.ok(lowDisk.json.issues.some((issue) => issue.code === 'disk_space_low'));
});

test('restore refuses to overwrite a non-empty target directory', async () => {
  const target = path.join(ROOT, 'non-empty-target');
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'keep.txt'), 'do not delete');
  const res = cli(['restore', '--repo', REPO, '--backup', state.full2, '--target-dir', target], { allowFailure: true });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Refusing to overwrite non-empty target directory/i);
  assert.equal(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'do not delete');
});

test('individual file size cap splits a backup safely and the split backup restores', async () => {
  const { source, split } = state.ports;
  // Cap above one 16 MiB WAL segment but below the generated data size so the
  // backup must split into multiple chunks while WAL files remain valid.
  const limit = 17 * MIB;
  psql(source, `CREATE TABLE public.bigblob (data bytea); INSERT INTO public.bigblob (data) SELECT decode(string_agg(md5(g::text), ''), 'hex') FROM generate_series(1, 1500000) g;`);
  await switchWal(source);
  const res = cli(['backup', '--repo', REPO, '--host', '127.0.0.1', '--port', String(source), '--user', 'postgres', '--database', DATABASE, '--type', 'full', '--max-file-bytes', String(limit)]);
  assert.equal(res.status, 0, res.stderr);
  const backup = res.json.backup;
  state.splitFull = backup.id;
  assert.ok(backup.chunks.length > 1, `backup should be split into multiple chunks, got ${backup.chunks.length}`);
  for (const chunk of backup.chunks) {
    assert.ok(chunk.size <= limit, `chunk ${chunk.file} is ${chunk.size} > ${limit}`);
    assert.equal(fs.statSync(path.join(REPO, chunk.file)).size, chunk.size);
  }
  assert.ok(backup.max_chunk_bytes <= limit);
  assert.ok(fs.statSync(path.join(REPO, backup.backup_manifest)).size <= limit);
  const verify = cli(['verify', '--repo', REPO, '--backup', backup.id]);
  assert.equal(verify.status, 0, verify.stdout);
  assert.equal(verify.json.ok, true);
  const target = path.join(ROOT, 'restore-split');
  const restore = cli(['restore', '--repo', REPO, '--backup', backup.id, '--target-dir', target, '--port', String(split)]);
  assert.equal(restore.status, 0, restore.stderr);
  startCluster(target, path.join(ROOT, 'restore-split.log'));
  waitPromoted(split);
  assert.equal(Number(psql(split, 'SELECT count(*) FROM public.items')), state.expectedRows);
  assert.equal(Number(psql(split, 'SELECT octet_length(data) FROM public.bigblob')), 24000000);
  stopCluster(target);
});

test('migration restores the latest chain on a new server after the original is stopped, including roles and permissions', async () => {
  const { source, migration } = state.ports;
  stopCluster(DATA); // original server is gone during migration
  const target = path.join(ROOT, 'restore-migration');
  const restore = cli(['restore', '--repo', REPO, '--backup', 'latest', '--target-dir', target, '--port', String(migration)]);
  assert.equal(restore.status, 0, restore.stderr);
  assert.deepEqual(restore.json.chain.map((c) => c.id), [state.splitFull]);
  startCluster(target, path.join(ROOT, 'restore-migration.log'));
  waitPromoted(migration);
  assert.equal(psql(migration, 'SELECT pg_is_in_recovery()'), 'f');
  assert.equal(Number(psql(migration, 'SELECT count(*) FROM public.items')), state.expectedRows);
  assert.equal(Number(psql(migration, 'SELECT octet_length(data) FROM public.bigblob')), 24000000);
  assert.equal(psql(migration, `SELECT rolcanlogin FROM pg_roles WHERE rolname = 'karna_app_test'`), 't');
  assert.equal(psql(migration, `SELECT has_table_privilege('karna_app_test', 'public.items', 'SELECT')`), 't');
  assert.equal(Number(psql(migration, 'SELECT count(*) FROM public.items', { user: 'karna_app_test' })), state.expectedRows);
  const denied = run(pg('psql'), ['-h', '127.0.0.1', '-p', String(migration), '-U', 'karna_app_test', '-d', DATABASE, '-v', 'ON_ERROR_STOP=1', '-At', '-c', `INSERT INTO public.items (name, qty) VALUES ('should-fail', 1)`], { allowFailure: true });
  assert.notEqual(denied.status, 0);
  assert.match(denied.stderr, /permission denied/i);
  stopCluster(target);
  assert.equal(source > 0, true);
});
