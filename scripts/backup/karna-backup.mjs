#!/usr/bin/env node
// K.A.R.N.A. PostgreSQL 18 backup and recovery CLI.
// Uses only PostgreSQL-supported tools:
//   pg_basebackup (full + incremental with backup_manifest), WAL archiving,
//   pg_combinebackup, pg_verifybackup, and point-in-time recovery.
// pgBackRest is not available for Windows PostgreSQL servers, so this CLI
// implements the same backup chain with the native PostgreSQL 18 toolset.
//
// Commands:
//   backup     --repo DIR [--type auto|full|incremental] [--retries N] [--max-file-bytes N] [--retention-days N]
//   wal-push   --repo DIR --wal-path FILE --wal-file NAME
//   wal-get    --repo DIR --wal-file NAME --target FILE
//   verify     --repo DIR [--backup ID] [--deep]
//   prune      --repo DIR [--retention-days N]
//   status     --repo DIR [--as-of YYYY-MM-DD]
//   monitor    --repo DIR [--max-age-hours N] [--min-free-bytes N] [--restore-test-days N] [--skip-hash]
//   restore    --repo DIR --target-dir DIR [--backup ID|latest] [--target-time ISO] [--port N] [--start] [--record-test]
//   list       --repo DIR
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const MANIFEST_VERSION = 1;
const MIB = 1024 * 1024;
const DEFAULT_MAX_FILE_BYTES = 85 * MIB; // strictly below 90 MB (both 90,000,000 and 90 MiB)
const DEFAULT_RETENTION_DAYS = 30;
const DEFAULT_FULL_INTERVAL_DAYS = 7;
const WAL_SEGMENT_BYTES = 16 * MIB;
const DEFAULT_REPO = process.env.KARNA_BACKUP_REPO || 'E:/KarnaBackups/karna-pg';
const IST_TZ = 'Asia/Kolkata';
const PG_BIN_CANDIDATES = [
  process.env.KARNA_PG_BIN,
  'C:\\Program Files\\PostgreSQL\\18\\bin',
  'C:\\Program Files\\PostgreSQL\\17\\bin',
  'C:\\Program Files\\PostgreSQL\\16\\bin',
].filter(Boolean);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseArgs(argv) {
  const options = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        options[key] = next;
        i += 1;
      } else {
        options[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { command: positional[0], options, positional };
}

function toInt(value, fallback) {
  if (value === undefined || value === null || value === true) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function readEnvFile() {
  const envPath = path.join(PROJECT_ROOT, 'backend', '.env');
  const values = {};
  try {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Za-z0-9_]+)\s*=(.*)$/);
      if (!match) continue;
      values[match[1]] = match[2].trim().replace(/^["']|["']$/g, '');
    }
  } catch {
    // backend/.env is optional for isolated test clusters.
  }
  return values;
}

function resolveConnection(options) {
  const env = readEnvFile();
  const rawUrl = process.env.KARNA_DATABASE_URL || env.KARNA_DATABASE_URL || 'postgresql://postgres@127.0.0.1:5433/karna_rebuild';
  let url = null;
  try {
    url = new URL(rawUrl);
  } catch {
    // handled by defaults below
  }
  const pick = (...values) => values.find((value) => value !== undefined && value !== null && value !== '');
  const port = toInt(pick(options.port, process.env.KARNA_BACKUP_PG_PORT, url?.port), 5432);
  return {
    host: pick(options.host, process.env.KARNA_BACKUP_PG_HOST, url?.hostname, '127.0.0.1'),
    port,
    user: pick(options.user, process.env.KARNA_BACKUP_PG_USER, url ? decodeURIComponent(url.username) : undefined, 'postgres'),
    password: pick(options.password, process.env.KARNA_BACKUP_PG_PASSWORD, process.env.PGPASSWORD, url ? decodeURIComponent(url.password) : ''),
    database: pick(options.database, process.env.KARNA_BACKUP_PG_DATABASE, url ? decodeURIComponent(url.pathname.replace(/^\//, '')) : undefined, 'postgres'),
  };
}

function sanitize(text, conn) {
  let value = String(text ?? '');
  if (conn?.password) value = value.split(conn.password).join('***');
  return value;
}

async function findPgTool(name) {
  for (const dir of PG_BIN_CANDIDATES) {
    const candidate = path.join(dir, process.platform === 'win32' ? `${name}.exe` : name);
    try {
      await fsp.access(candidate);
      return candidate;
    } catch {
      // try next candidate
    }
  }
  return name;
}

function runTool(tool, args, { env = {}, conn = null, allowFailure = false } = {}) {
  return new Promise((resolve, reject) => {
    const mergedEnv = { ...process.env, ...env };
    const child = spawn(tool, args, { env: mergedEnv, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', (error) => reject(new Error(`Could not start ${path.basename(tool)}: ${error.message}`)));
    child.on('close', (code) => {
      const result = { code, stdout, stderr: sanitize(stderr, conn) };
      if (code !== 0 && !allowFailure) {
        reject(new Error(`${path.basename(tool)} failed with exit code ${code}${result.stderr.trim() ? `: ${result.stderr.trim()}` : ''}`));
      } else {
        resolve(result);
      }
    });
  });
}

function istParts(date = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: IST_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const parts = Object.fromEntries(formatter.formatToParts(date).map((p) => [p.type, p.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}${parts.minute}${parts.second}`,
    hour: Number(parts.hour),
  };
}

function istDate(date = new Date()) {
  return istParts(date).date;
}

function makeBackupId(type, date = new Date()) {
  const p = istParts(date);
  return `${p.date.replace(/-/g, '')}-${p.time}-${type === 'full' ? 'F' : 'I'}`;
}

function addDays(dateText, days) {
  const [y, m, d] = dateText.split('-').map(Number);
  const ms = Date.UTC(y, m - 1, d) + days * 86400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

function dateRange(startDate, endDate) {
  const dates = [];
  let current = startDate;
  let guard = 0;
  while (current <= endDate && guard < 10000) {
    dates.push(current);
    current = addDays(current, 1);
    guard += 1;
  }
  return dates;
}

export function findMissingDates(backupDates, asOfDate) {
  const unique = [...new Set(backupDates.filter(Boolean))].sort();
  if (!unique.length) return [];
  const start = unique[0];
  const expected = dateRange(start, asOfDate);
  const present = new Set(unique);
  return expected.filter((date) => !present.has(date));
}

function repoPaths(repo) {
  return {
    root: repo,
    manifest: path.join(repo, 'manifest.json'),
    backups: path.join(repo, 'backups'),
    wal: path.join(repo, 'wal'),
    logs: path.join(repo, 'logs'),
    tmp: path.join(repo, 'tmp'),
    stateLock: path.join(repo, '.state.lock'),
    jobLock: path.join(repo, '.job.lock'),
  };
}

function defaultManifest(options = {}) {
  return {
    version: MANIFEST_VERSION,
    created_at: new Date().toISOString(),
    engine: 'postgresql-18-native',
    settings: {
      max_file_bytes: toInt(options['max-file-bytes'], DEFAULT_MAX_FILE_BYTES),
      retention_days: toInt(options['retention-days'], DEFAULT_RETENTION_DAYS),
      full_interval_days: DEFAULT_FULL_INTERVAL_DAYS,
      wal_segment_bytes: WAL_SEGMENT_BYTES,
    },
    backups: [],
    wal_archives: [],
    failed_jobs: [],
    wal_failures: [],
    last_retention: null,
    last_restore_test: null,
  };
}

async function ensureRepo(repo, options = {}) {
  const paths = repoPaths(repo);
  for (const dir of [paths.root, paths.backups, paths.wal, paths.logs, paths.tmp]) {
    await fsp.mkdir(dir, { recursive: true });
  }
  if (!fs.existsSync(paths.manifest)) {
    await saveManifestAtomic(paths.manifest, defaultManifest(options));
  }
  return paths;
}

async function saveManifestAtomic(manifestPath, manifest) {
  const tmp = `${manifestPath}.tmp-${process.pid}-${Date.now()}`;
  await fsp.writeFile(tmp, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  // On Windows, replacing a file can fail with EPERM/EBUSY while a reader
  // (status polling, antivirus, archive_command) briefly holds it. Retry.
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fsp.rename(tmp, manifestPath);
      return;
    } catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 25) {
        await fsp.rm(tmp, { force: true }).catch(() => {});
        throw error;
      }
      await sleep(Math.min(1000, 40 * attempt));
    }
  }
}

async function loadManifest(repo) {
  const manifestPath = repoPaths(repo).manifest;
  try {
    const parsed = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
    if (parsed.version !== MANIFEST_VERSION) throw new Error(`Unsupported manifest version ${parsed.version}`);
    parsed.backups ??= [];
    parsed.wal_archives ??= [];
    parsed.failed_jobs ??= [];
    parsed.wal_failures ??= [];
    parsed.settings ??= {};
    return parsed;
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`Backup repository is not initialised: ${repo}`);
    throw error;
  }
}

async function acquireLock(lockDir, { timeoutMs = 30000, staleMs = 10 * 60_000 } = {}) {
  const started = Date.now();
  for (;;) {
    try {
      await fsp.mkdir(lockDir);
      await fsp.writeFile(path.join(lockDir, 'owner'), `${process.pid} ${new Date().toISOString()}\n`).catch(() => {});
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const info = await fsp.stat(lockDir);
        if (Date.now() - info.mtimeMs > staleMs) {
          await fsp.rm(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        // lock disappeared; retry
      }
      if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for lock ${lockDir}`);
      await sleep(50);
    }
  }
}

async function releaseLock(lockDir) {
  await fsp.rm(lockDir, { recursive: true, force: true }).catch(() => {});
}

async function withState(repo, fn) {
  const paths = repoPaths(repo);
  await acquireLock(paths.stateLock, { timeoutMs: 30000, staleMs: 120_000 });
  try {
    const manifest = await loadManifest(repo);
    const result = await fn(manifest);
    await saveManifestAtomic(paths.manifest, manifest);
    return result;
  } finally {
    await releaseLock(paths.stateLock);
  }
}

async function logEvent(repo, level, message, extra = null) {
  const paths = repoPaths(repo);
  const line = `${new Date().toISOString()} [${level.toUpperCase()}] ${message}${extra ? ` ${JSON.stringify(extra)}` : ''}`;
  try {
    await fsp.mkdir(paths.logs, { recursive: true });
    await fsp.appendFile(path.join(paths.logs, 'backup.log'), `${line}\n`, 'utf8');
  } catch {
    // logging must never break a backup
  }
  if (level === 'error' || level === 'warn') console.error(line);
}

async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

async function dirSize(dir) {
  let total = 0;
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await dirSize(full);
    else if (entry.isFile()) total += (await fsp.stat(full)).size;
  }
  return total;
}

function lsnToWalSegment(lsn, timeline = 1) {
  const [hi, lo] = String(lsn).split('/');
  if (hi === undefined || lo === undefined) throw new Error(`Invalid LSN: ${lsn}`);
  const bytePos = (BigInt(`0x${hi}`) << 32n) + BigInt(`0x${lo}`);
  const segSize = BigInt(WAL_SEGMENT_BYTES);
  const segNo = bytePos / segSize;
  const log = segNo / 256n;
  const seg = segNo % 256n;
  return `${Number(timeline).toString(16).padStart(8, '0')}${log.toString(16).padStart(8, '0')}${seg.toString(16).padStart(8, '0')}`.toUpperCase();
}

function walSegmentIndex(name) {
  const log = BigInt(`0x${name.slice(8, 16)}`);
  const seg = BigInt(`0x${name.slice(16, 24)}`);
  return log * 256n + seg;
}

function isWalSegmentName(name) {
  return /^[0-9A-F]{24}$/.test(name);
}

function isWalFileName(name) {
  return isWalSegmentName(name) || /^[0-9A-F]{8}\.history$/.test(name) || /^[0-9A-F]{24}\.[0-9A-F]{8}\.backup$/.test(name);
}

export function findWalGaps(walNames, backups = []) {
  const issues = [];
  const segments = walNames.filter(isWalSegmentName).sort();
  const byTimeline = new Map();
  for (const name of segments) {
    const timeline = name.slice(0, 8);
    if (!byTimeline.has(timeline)) byTimeline.set(timeline, []);
    byTimeline.get(timeline).push(name);
  }
  for (const [timeline, names] of byTimeline) {
    let prev = null;
    for (const name of names) {
      const idx = walSegmentIndex(name);
      if (prev !== null && idx > prev + 1n) {
        const missing = [];
        for (let i = prev + 1n; i < idx && missing.length < 20; i += 1n) {
          const log = (i / 256n).toString(16).padStart(8, '0');
          const seg = (i % 256n).toString(16).padStart(8, '0');
          missing.push(`${timeline}${log}${seg}`.toUpperCase());
        }
        issues.push({ code: 'wal_gap', message: `Missing WAL segments on timeline ${parseInt(timeline, 16)} between ${names[names.indexOf(name) - 1]} and ${name}`, missing });
      }
      prev = idx;
    }
  }
  // Each backup needs an archived WAL path from its start segment onward,
  // even when its whole timeline has no archived segments at all.
  for (const backup of backups.filter((b) => b.wal_start_segment)) {
    const tli = Number(backup.timeline) || 1;
    const timeline = tli.toString(16).padStart(8, '0').toUpperCase();
    const names = byTimeline.get(timeline) || [];
    const present = new Set(names);
    const startIdx = walSegmentIndex(backup.wal_start_segment);
    const lastIdx = names.length ? walSegmentIndex(names[names.length - 1]) : null;
    if (lastIdx === null || lastIdx < startIdx) {
      issues.push({ code: 'wal_missing_after_backup', message: `No archived WAL at or after start segment ${backup.wal_start_segment} for backup ${backup.id}`, missing: [backup.wal_start_segment] });
      continue;
    }
    const missing = [];
    for (let i = startIdx; i <= lastIdx && missing.length < 50; i += 1n) {
      const log = (i / 256n).toString(16).padStart(8, '0');
      const seg = (i % 256n).toString(16).padStart(8, '0');
      const name = `${timeline}${log}${seg}`.toUpperCase();
      if (!present.has(name)) missing.push(name);
    }
    if (missing.length) {
      issues.push({ code: 'wal_gap', message: `Backup ${backup.id} needs missing WAL segment(s) starting at ${missing[0]}`, missing });
    }
  }
  return issues;
}

async function archiveDirToChunks(repo, dir, chunksDir, maxBytes) {
  await fsp.mkdir(chunksDir, { recursive: true });
  const tar = spawn('tar', ['-czf', '-', '-C', dir.replace(/\\/g, '/'), '.'], { windowsHide: true });
  let stderr = '';
  tar.stderr.on('data', (chunk) => { stderr += String(chunk); });
  const closePromise = new Promise((resolve, reject) => {
    tar.on('error', reject);
    tar.on('close', (code) => resolve(code));
  });
  let index = 0;
  let current = null;
  const chunks = [];
  let totalBytes = 0;

  const finishCurrent = async () => {
    if (!current) return;
    await current.handle.close();
    const rel = path.relative(repo, current.full).replace(/\\/g, '/');
    chunks.push({ file: rel, size: current.size, sha256: current.hash.digest('hex') });
    totalBytes += current.size;
    current = null;
  };
  const ensureCurrent = async () => {
    if (current) return;
    index += 1;
    const name = `part-${String(index).padStart(4, '0')}.bin`;
    const full = path.join(chunksDir, name);
    const handle = await fsp.open(full, 'w');
    current = { name, full, handle, size: 0, hash: crypto.createHash('sha256') };
  };

  try {
    for await (const buf of tar.stdout) {
      let offset = 0;
      while (offset < buf.length) {
        await ensureCurrent();
        const room = maxBytes - current.size;
        const take = Math.min(room, buf.length - offset);
        const piece = buf.subarray(offset, offset + take);
        await current.handle.write(piece);
        current.hash.update(piece);
        current.size += take;
        offset += take;
        if (current.size >= maxBytes) await finishCurrent();
      }
    }
    await finishCurrent();
    if (!chunks.length) throw new Error('Backup archive produced no data.');
  } catch (error) {
    tar.kill();
    await finishCurrent().catch(() => {});
    await fsp.rm(chunksDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  const closeCode = await closePromise.catch(() => -1);
  if (closeCode !== 0) {
    await fsp.rm(chunksDir, { recursive: true, force: true }).catch(() => {});
    throw new Error(`tar archive failed with exit code ${closeCode}: ${stderr.trim()}`);
  }
  if (chunks.some((chunk) => chunk.size > maxBytes)) {
    await fsp.rm(chunksDir, { recursive: true, force: true }).catch(() => {});
    throw new Error(`Backup produced a chunk above the ${maxBytes} byte file limit. Backup was not recorded.`);
  }
  return { chunks, totalBytes };
}

async function extractChunks(repo, chunks, outDir, maxBytes) {
  await fsp.mkdir(outDir, { recursive: true });
  const tar = spawn('tar', ['-xzf', '-', '-C', outDir.replace(/\\/g, '/')], { windowsHide: true });
  let stderr = '';
  tar.stderr.on('data', (chunk) => { stderr += String(chunk); });
  const tarExit = new Promise((resolve, reject) => {
    tar.on('error', reject);
    tar.on('close', (code) => resolve(code));
  });
  tar.stdin.on('error', () => {});
  try {
    for (const chunk of chunks) {
      const full = path.resolve(repo, chunk.file);
      if (!full.startsWith(path.resolve(repo) + path.sep)) throw new Error(`Invalid chunk path: ${chunk.file}`);
      let info;
      try {
        info = await fsp.stat(full);
      } catch {
        throw new Error(`Missing backup chunk: ${chunk.file}`);
      }
      if (!info.isFile() || info.size !== chunk.size) throw new Error(`Chunk size mismatch: ${chunk.file}`);
      if (info.size > maxBytes) throw new Error(`Chunk exceeds maximum file size (${info.size} > ${maxBytes}): ${chunk.file}`);
      const hash = crypto.createHash('sha256');
      for await (const buf of createReadStream(full)) {
        hash.update(buf);
        if (tar.stdin.destroyed || tar.exitCode !== null) throw new Error(`tar exited early with code ${tar.exitCode}: ${stderr.trim()}`);
        if (!tar.stdin.write(buf)) {
          await Promise.race([
            once(tar.stdin, 'drain'),
            tarExit.then((code) => { throw new Error(`tar exited early with code ${code}: ${stderr.trim()}`); }),
          ]);
        }
      }
      if (hash.digest('hex') !== chunk.sha256) throw new Error(`Chunk checksum mismatch: ${chunk.file}`);
    }
    tar.stdin.end();
    const code = await tarExit;
    if (code !== 0) throw new Error(`tar extract failed with exit code ${code}: ${stderr.trim()}`);
  } catch (error) {
    tar.kill();
    throw error;
  }
}

async function verifyChunkSet(repo, chunks, maxBytes, { hash = true } = {}) {
  const issues = [];
  for (const chunk of chunks) {
    const full = path.resolve(repo, chunk.file);
    if (!full.startsWith(path.resolve(repo) + path.sep)) {
      issues.push(`Invalid chunk path recorded: ${chunk.file}`);
      continue;
    }
    let info;
    try {
      info = await fsp.stat(full);
    } catch {
      issues.push(`Missing chunk file: ${chunk.file}`);
      continue;
    }
    if (info.size > maxBytes) issues.push(`Chunk exceeds size limit ${maxBytes}: ${chunk.file} (${info.size} bytes)`);
    if (info.size !== chunk.size) issues.push(`Chunk size mismatch: ${chunk.file} (recorded ${chunk.size}, actual ${info.size})`);
    if (hash) {
      const digest = await sha256File(full);
      if (digest !== chunk.sha256) issues.push(`Chunk checksum mismatch: ${chunk.file}`);
    }
  }
  return issues;
}

function backupChain(manifest, backup) {
  const chain = [];
  const seen = new Set();
  let current = backup;
  while (current) {
    if (seen.has(current.id)) throw new Error(`Backup chain loop detected at ${current.id}`);
    seen.add(current.id);
    chain.unshift(current);
    if (current.type === 'full') break;
    if (!current.parent_id) throw new Error(`Incremental backup ${current.id} has no parent`);
    current = manifest.backups.find((b) => b.id === current.parent_id);
    if (!current) throw new Error(`Missing parent backup ${manifest.backups.find((b) => b.id === backup.id)?.parent_id}`);
  }
  if (!chain.length || chain[0].type !== 'full') throw new Error(`Backup chain for ${backup.id} has no full backup`);
  return chain;
}

function parseBackupManifestInfo(manifestJson, labelText = '') {
  const range = manifestJson?.['WAL-Ranges']?.[0];
  const labelMatch = labelText.match(/START WAL LOCATION:\s*([0-9A-Fa-f]+)\/([0-9A-Fa-f]+)/);
  const timelineMatch = labelText.match(/START TIMELINE:\s*(\d+)/) || manifestJson?.['WAL-Ranges']?.[0]?.Timeline;
  const startLsn = range?.['Start-LSN'] || (labelMatch ? `${labelMatch[1]}/${labelMatch[2]}` : null);
  const stopLsn = range?.['End-LSN'] || startLsn;
  const timeline = Number(range?.Timeline ?? timelineMatch ?? 1);
  if (!startLsn) throw new Error('Backup manifest does not contain a WAL start LSN.');
  return { startLsn, stopLsn, timeline };
}

async function effectiveSettings(manifest, options) {
  const settings = { ...defaultManifest(options).settings, ...(manifest.settings || {}) };
  if (options['max-file-bytes'] !== undefined) settings.max_file_bytes = toInt(options['max-file-bytes'], settings.max_file_bytes);
  if (options['retention-days'] !== undefined) settings.retention_days = toInt(options['retention-days'], settings.retention_days);
  return settings;
}

function pgEnv(conn) {
  const env = {};
  if (conn?.password) env.PGPASSWORD = conn.password;
  return env;
}

async function copyFileAtomic(source, target) {
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  await fsp.copyFile(source, tmp);
  await fsp.rename(tmp, target);
}

async function registerWalFromFile(repo, sourcePath, walName, { source = 'basebackup' } = {}) {
  const paths = repoPaths(repo);
  const manifest = await loadManifest(repo);
  const maxBytes = toInt(manifest.settings?.max_file_bytes, DEFAULT_MAX_FILE_BYTES);
  if (!isWalFileName(walName)) throw new Error(`Invalid WAL file name: ${walName}`);
  const info = await fsp.stat(sourcePath);
  if (info.size > maxBytes) {
    throw new Error(`WAL file ${walName} is ${info.size} bytes, above the ${maxBytes} byte file limit.`);
  }
  const digest = await sha256File(sourcePath);
  await withState(repo, async (state) => {
    const existing = state.wal_archives.find((entry) => entry.name === walName);
    if (existing) {
      if (existing.sha256 !== digest) throw new Error(`WAL file collision: ${walName} already archived with a different checksum.`);
      return;
    }
    await copyFileAtomic(sourcePath, path.join(paths.wal, walName));
    state.wal_archives.push({
      name: walName,
      timeline: isWalSegmentName(walName) ? parseInt(walName.slice(0, 8), 16) : null,
      size: info.size,
      sha256: digest,
      archived_at: new Date().toISOString(),
      source,
    });
  });
}

async function pruneRepository(repo, manifest, { retentionDays, now = new Date() } = {}) {
  const settings = await effectiveSettings(manifest, {});
  const days = retentionDays ?? settings.retention_days ?? DEFAULT_RETENTION_DAYS;
  const cutoff = now.getTime() - days * 86400_000;
  const complete = manifest.backups.filter((b) => b.status === 'complete');
  const newest = complete.slice().sort((a, b) => new Date(b.finished_at) - new Date(a.finished_at))[0] || null;
  const expired = complete.filter((b) => new Date(b.finished_at).getTime() < cutoff && b.id !== newest?.id);
  const keepIds = new Set(complete.filter((b) => new Date(b.finished_at).getTime() >= cutoff || b.id === newest?.id).map((b) => b.id));
  // Keep every ancestor needed by a retained incremental backup.
  for (const id of [...keepIds]) {
    const backup = complete.find((b) => b.id === id);
    if (!backup) continue;
    try {
      for (const item of backupChain(manifest, backup)) keepIds.add(item.id);
    } catch {
      // A broken chain is not a prune target; keep it visible to monitor.
      keepIds.add(id);
    }
  }
  const removeBackups = expired.filter((b) => !keepIds.has(b.id));
  const removedBackupIds = [];
  for (const backup of removeBackups) {
    await fsp.rm(path.join(repoPaths(repo).backups, backup.id), { recursive: true, force: true }).catch(() => {});
    removedBackupIds.push(backup.id);
  }
  manifest.backups = manifest.backups.filter((b) => !removedBackupIds.includes(b.id));

  // Remove WAL only when every retained backup starts later than that segment.
  const retained = manifest.backups.filter((b) => b.status === 'complete' && b.wal_start_segment);
  const removedWal = [];
  if (retained.length) {
    const oldest = retained.slice().sort((a, b) => {
      const ta = Number(a.timeline) || 1;
      const tb = Number(b.timeline) || 1;
      if (ta !== tb) return ta - tb;
      return a.wal_start_segment < b.wal_start_segment ? -1 : 1;
    })[0];
    const oldestTli = Number(oldest.timeline) || 1;
    const oldestIdx = walSegmentIndex(oldest.wal_start_segment);
    const keepWal = [];
    for (const entry of manifest.wal_archives) {
      if (!isWalSegmentName(entry.name)) {
        keepWal.push(entry);
        continue;
      }
      const tli = Number(entry.timeline) || parseInt(entry.name.slice(0, 8), 16);
      const idx = walSegmentIndex(entry.name);
      const obsolete = tli < oldestTli || (tli === oldestTli && idx < oldestIdx);
      if (obsolete) {
        await fsp.rm(path.join(repoPaths(repo).wal, entry.name), { force: true }).catch(() => {});
        removedWal.push(entry.name);
      } else {
        keepWal.push(entry);
      }
    }
    manifest.wal_archives = keepWal;
  }
  const retentionCutoff = now.getTime() - Math.max(days, 30) * 86400_000;
  manifest.failed_jobs = manifest.failed_jobs.filter((job) => new Date(job.failed_at).getTime() >= retentionCutoff);
  manifest.last_retention = { at: now.toISOString(), retention_days: days, removed_backups: removedBackupIds, removed_wal: removedWal };
  return { removed_backups: removedBackupIds, removed_wal: removedWal, kept_backups: manifest.backups.length };
}

async function doBackup(repo, options, conn, attemptInfo = {}) {
  const paths = await ensureRepo(repo, options);
  const startedAt = new Date();
  let type = options.type || 'auto';
  const manifestBefore = await loadManifest(repo);
  const settings = await effectiveSettings(manifestBefore, options);
  const latest = manifestBefore.backups.filter((b) => b.status === 'complete').sort((a, b) => new Date(b.finished_at) - new Date(a.finished_at))[0] || null;
  if (type === 'auto') {
    const fullIntervalDays = toInt(options['full-interval-days'], settings.full_interval_days ?? DEFAULT_FULL_INTERVAL_DAYS);
    const needsFull = !latest || (Date.now() - new Date(latest.finished_at).getTime()) > fullIntervalDays * 86400_000;
    type = needsFull ? 'full' : 'incremental';
  }
  if (!['full', 'incremental'].includes(type)) throw new Error(`Unknown backup type: ${type}`);
  if (type === 'incremental' && !latest) throw new Error('Incremental backup needs an existing full backup.');
  if (type === 'incremental' && options.parent && options.parent !== latest.id) {
    // explicit parent is allowed for chain tests; resolve below
  }
  const parent = type === 'incremental'
    ? (options.parent ? manifestBefore.backups.find((b) => b.id === options.parent) : latest)
    : null;
  if (type === 'incremental' && !parent) throw new Error(`Parent backup not found: ${options.parent}`);
  if (type === 'incremental') {
    try {
      backupChain(manifestBefore, parent);
    } catch (error) {
      // still allow talking to PG? fail early with a clear message
      throw new Error(`Cannot use parent backup ${parent.id}: ${error.message}`);
    }
  }

  const psql = await findPgTool('psql');
  const psqlArgs = ['-h', String(conn.host), '-p', String(conn.port), '-U', String(conn.user), '-d', String(conn.database), '-v', 'ON_ERROR_STOP=1', '-At', '-c'];

  const id = makeBackupId(type, startedAt);
  const stagingRoot = path.join(paths.tmp, id);
  const dataDir = path.join(stagingRoot, 'data');
  const chunksDir = path.join(repo, 'backups', id, 'chunks');
  const backupDir = path.join(repo, 'backups', id);
  const pgBasebackup = await findPgTool('pg_basebackup');
  const args = [
    '-h', String(conn.host), '-p', String(conn.port), '-U', String(conn.user),
    '-D', dataDir, '-Fp', '-X', 'stream',
    '--manifest-checksums=SHA256', '-c', 'fast',
  ];
  let parentManifestPath = null;
  if (type === 'incremental') {
    parentManifestPath = path.join(paths.backups, parent.id, 'backup_manifest');
    if (!fs.existsSync(parentManifestPath)) {
      throw new Error(`Parent backup manifest is missing: ${parentManifestPath}. Cannot take an incremental backup.`);
    }
    args.push(`--incremental=${parentManifestPath}`);
  }

  await logEvent(repo, 'info', `Starting ${type} backup ${id} from ${conn.host}:${conn.port}/${conn.database}${parent ? ` (parent ${parent.id})` : ''}`);
  try {
    const preflight = await runTool(psql, [...psqlArgs, "SELECT current_setting('archive_mode') || '|' || current_setting('summarize_wal')"], { env: pgEnv(conn), conn });
    const [archiveMode, summarizeWal] = preflight.stdout.trim().split('|');
    if (!['on', 'always'].includes(archiveMode)) {
      throw new Error(`WAL archiving is disabled (archive_mode=${archiveMode || 'unknown'}). Enable archive_mode and archive_command, restart PostgreSQL, then retry.`);
    }
    if (type === 'incremental' && summarizeWal !== 'on') {
      throw new Error('Incremental backups need summarize_wal=on. Enable it and restart PostgreSQL, then retry.');
    }
    await fsp.mkdir(stagingRoot, { recursive: true });
    await runTool(pgBasebackup, args, { env: pgEnv(conn), conn });

    const manifestJson = JSON.parse(await fsp.readFile(path.join(dataDir, 'backup_manifest'), 'utf8'));
    const labelText = await fsp.readFile(path.join(dataDir, 'backup_label'), 'utf8').catch(() => '');
    const info = parseBackupManifestInfo(manifestJson, labelText);
    const walStartSegment = lsnToWalSegment(info.startLsn, info.timeline);
    const walStopSegment = lsnToWalSegment(info.stopLsn, info.timeline);

    // Force the current WAL segment to be archived so the backup stop segment
    // is in the archive before the backup is recorded. Archived segments are
    // complete; the partial WAL copy inside the base backup is never used as
    // an archive source (that would collide with the completed segment).
    await runTool(psql, [...psqlArgs, 'SELECT pg_switch_wal()'], { env: pgEnv(conn), conn });
    let archived = false;
    const archiveDeadline = Date.now() + 120000;
    while (Date.now() < archiveDeadline) {
      const current = await loadManifest(repo);
      if (current.wal_archives.some((w) => w.name === walStopSegment)) {
        archived = true;
        break;
      }
      await sleep(250);
    }
    if (!archived) {
      throw new Error(`WAL segment ${walStopSegment} was not archived within 120s. Check archive_command and pg_stat_archiver.`);
    }

    await fsp.mkdir(backupDir, { recursive: true });
    const manifestCopy = path.join(backupDir, 'backup_manifest');
    await copyFileAtomic(path.join(dataDir, 'backup_manifest'), manifestCopy);
    const manifestCopyInfo = await fsp.stat(manifestCopy);
    if (manifestCopyInfo.size > settings.max_file_bytes) {
      throw new Error(`Backup manifest file is ${manifestCopyInfo.size} bytes, above the ${settings.max_file_bytes} byte file limit.`);
    }

    const { chunks, totalBytes } = await archiveDirToChunks(repo, dataDir, chunksDir, settings.max_file_bytes);
    const finishedAt = new Date();
    const entry = {
      id,
      date: istDate(finishedAt),
      type,
      status: 'complete',
      parent_id: parent?.id ?? null,
      started_at: startedAt.toISOString(),
      finished_at: finishedAt.toISOString(),
      timeline: info.timeline,
      backup_start_lsn: info.startLsn,
      backup_stop_lsn: info.stopLsn,
      wal_start_segment: walStartSegment,
      wal_stop_segment: walStopSegment,
      chunks,
      total_bytes: totalBytes,
      chunk_count: chunks.length,
      max_chunk_bytes: Math.max(...chunks.map((c) => c.size)),
      system_identifier: manifestJson['System-Identifier'] ?? null,
      source: { host: conn.host, port: conn.port, database: conn.database },
      backup_manifest: path.relative(repo, manifestCopy).replace(/\\/g, '/'),
    };
    const result = await withState(repo, async (state) => {
      const effective = await effectiveSettings(state, options);
      state.settings = { ...state.settings, ...effective };
      if (state.backups.some((b) => b.id === id)) throw new Error(`Backup id already exists: ${id}`);
      state.backups.push(entry);
      state.failed_jobs = state.failed_jobs.filter((job) => !(job.date === entry.date && job.type === type));
      const prune = await pruneRepository(repo, state, { retentionDays: effective.retention_days });
      return { entry, prune };
    });
    await fsp.rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
    await logEvent(repo, 'info', `Completed ${type} backup ${id}`, { chunks: chunks.length, max_chunk_bytes: entry.max_chunk_bytes, total_bytes: totalBytes });
    return { ok: true, backup: result.entry, retention: result.prune, attempts: attemptInfo.attempt ?? 1 };
  } catch (error) {
    const message = sanitize(error.message, conn);
    await fsp.rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(backupDir, { recursive: true, force: true }).catch(() => {});
    await withState(repo, async (state) => {
      state.failed_jobs.push({
        id,
        type,
        date: istDate(startedAt),
        started_at: startedAt.toISOString(),
        failed_at: new Date().toISOString(),
        attempt: attemptInfo.attempt ?? 1,
        parent_id: parent?.id ?? null,
        error: message,
      });
    }).catch(() => {});
    await logEvent(repo, 'error', `Backup ${id} failed`, { attempt: attemptInfo.attempt ?? 1, error: message });
    throw new Error(message);
  }
}

async function doBackupWithRetries(repo, options, conn) {
  const retries = Math.max(0, toInt(options.retries, 0));
  const retryDelayMs = Math.max(0, toInt(options['retry-delay-ms'], 5000));
  const paths = await ensureRepo(repo, options);
  await acquireLock(paths.jobLock, { timeoutMs: 10000, staleMs: 6 * 3600_000 });
  try {
    let lastError = null;
    for (let attempt = 1; attempt <= retries + 1; attempt += 1) {
      try {
        return await doBackup(repo, options, conn, { attempt });
      } catch (error) {
        lastError = error;
        if (attempt <= retries) {
          await logEvent(repo, 'warn', `Backup attempt ${attempt} failed; retrying in ${retryDelayMs}ms`, { error: error.message });
          await sleep(retryDelayMs);
        }
      }
    }
    throw lastError;
  } finally {
    await releaseLock(paths.jobLock);
  }
}

async function doWalPush(repo, options, conn) {
  const file = options['wal-file'];
  const sourcePath = options['wal-path'];
  const paths = await ensureRepo(repo);
  try {
    if (!file || !isWalFileName(file)) throw new Error(`Invalid WAL file name: ${file || '(missing)'}`);
    if (!sourcePath) throw new Error('Missing --wal-path');
    const manifest = await loadManifest(repo);
    const maxBytes = toInt(manifest.settings?.max_file_bytes, DEFAULT_MAX_FILE_BYTES);
    const info = await fsp.stat(sourcePath);
    if (info.size > maxBytes) {
      throw new Error(`WAL file ${file} is ${info.size} bytes, above the ${maxBytes} byte file limit. Refusing to archive an oversized file.`);
    }
    await registerWalFromFile(repo, sourcePath, file, { source: 'archive_command' });
    await withState(repo, async (state) => {
      state.wal_failures = state.wal_failures.filter((failure) => failure.file !== file);
    });
    console.log(`[wal-push] archived ${file}`);
    return { ok: true, file };
  } catch (error) {
    const message = sanitize(error.message, conn);
    await withState(repo, async (state) => {
      state.wal_failures.push({ file: String(file || ''), at: new Date().toISOString(), error: message });
    }).catch(() => {});
    await logEvent(repo, 'error', `WAL archive failed for ${file}: ${message}`);
    throw error;
  }
}

async function doWalGet(repo, options) {
  const file = options['wal-file'];
  const target = options['target'];
  if (!file || !isWalFileName(file)) throw new Error(`Invalid WAL file name: ${file || '(missing)'}`);
  if (!target) throw new Error('Missing --target');
  const source = path.join(repoPaths(repo).wal, file);
  if (!fs.existsSync(source)) {
    console.error(`[wal-get] ${file} is not in the archive`);
    process.exitCode = 1;
    return { ok: false, file };
  }
  await fsp.mkdir(path.dirname(target), { recursive: true });
  await fsp.copyFile(source, target);
  return { ok: true, file, target };
}

async function verifyBackupById(repo, manifest, backup, { hash = true } = {}) {
  const errors = [];
  const settings = await effectiveSettings(manifest, {});
  const maxBytes = toInt(settings.max_file_bytes, DEFAULT_MAX_FILE_BYTES);
  if (backup.status !== 'complete') errors.push(`Backup ${backup.id} is not complete (status ${backup.status}).`);
  for (const issue of await verifyChunkSet(repo, backup.chunks || [], maxBytes, { hash })) {
    errors.push(`Backup ${backup.id}: ${issue}`);
  }
  const manifestCopy = path.join(repoPaths(repo).backups, backup.id, 'backup_manifest');
  if (!fs.existsSync(manifestCopy)) errors.push(`Backup ${backup.id}: backup_manifest is missing.`);
  return errors;
}

async function verifyWalArchive(repo, manifest, { hash = true } = {}) {
  const paths = repoPaths(repo);
  const settings = await effectiveSettings(manifest, {});
  const maxBytes = toInt(settings.max_file_bytes, DEFAULT_MAX_FILE_BYTES);
  const errors = [];
  for (const entry of manifest.wal_archives) {
    const full = path.join(paths.wal, entry.name);
    let info;
    try {
      info = await fsp.stat(full);
    } catch {
      errors.push(`WAL archive file missing: ${entry.name}`);
      continue;
    }
    if (info.size > maxBytes) errors.push(`WAL file exceeds size limit: ${entry.name} (${info.size} bytes)`);
    if (info.size !== entry.size) errors.push(`WAL size mismatch: ${entry.name} (recorded ${entry.size}, actual ${info.size})`);
    if (hash) {
      const digest = await sha256File(full);
      if (digest !== entry.sha256) errors.push(`WAL checksum mismatch: ${entry.name}`);
    }
  }
  return errors;
}

async function materializeChain(repo, manifest, backup, outDir) {
  const paths = repoPaths(repo);
  const settings = await effectiveSettings(manifest, {});
  const maxBytes = toInt(settings.max_file_bytes, DEFAULT_MAX_FILE_BYTES);
  const chain = backupChain(manifest, backup);
  const errors = [];
  for (const item of chain) errors.push(...await verifyBackupById(repo, manifest, item, { hash: true }));
  const walNames = manifest.wal_archives.filter((w) => isWalSegmentName(w.name)).map((w) => w.name);
  const backupStartSegments = chain.map((b) => ({ id: b.id, timeline: b.timeline, wal_start_segment: b.wal_start_segment }));
  const walIssues = findWalGaps(walNames, backupStartSegments);
  for (const issue of walIssues) errors.push(`${issue.code}: ${issue.message}`);
  errors.push(...await verifyWalArchive(repo, manifest, { hash: true }));
  if (errors.length) {
    throw new Error(`Integrity check failed before restore:\n- ${[...new Set(errors)].join('\n- ')}`);
  }

  const workRoot = path.join(paths.tmp, `restore-${backup.id}-${Date.now()}`);
  await fsp.mkdir(workRoot, { recursive: true });
  const extractedDirs = [];
  try {
    const dbg = (...a) => { if (process.env.KARNA_BACKUP_DEBUG) console.error('[debug]', ...a); };
    for (const item of chain) {
      const itemDir = path.join(workRoot, item.id);
      dbg('extracting', item.id);
      await extractChunks(repo, item.chunks, itemDir, maxBytes);
      dbg('extracted', item.id);
      extractedDirs.push(itemDir);
    }
    if (chain.length === 1) {
      let moved = false;
      let lastError = null;
      for (let attempt = 1; attempt <= 12; attempt += 1) {
        try {
          await fsp.rename(extractedDirs[0], outDir);
          moved = true;
          break;
        } catch (error) {
          lastError = error;
          if (!['EPERM', 'EACCES', 'EBUSY', 'EXDEV'].includes(error.code)) throw error;
          await sleep(100 * attempt);
        }
      }
      if (!moved) {
        // Windows can reject a directory rename while a scanner or indexer
        // holds a handle; fall back to copying the restored tree.
        if (!lastError || !['EPERM', 'EACCES', 'EBUSY', 'EXDEV'].includes(lastError.code)) throw lastError;
        await fsp.cp(extractedDirs[0], outDir, { recursive: true });
      }
    } else {
      const pgCombine = await findPgTool('pg_combinebackup');
      dbg('combining', extractedDirs, outDir);
      await runTool(pgCombine, [...extractedDirs, '-o', outDir]);
      dbg('combined');
    }
    const pgVerify = await findPgTool('pg_verifybackup');
    dbg('verifying', outDir);
    const verifyResult = await runTool(pgVerify, [outDir], { allowFailure: true });
    dbg('verified', verifyResult.code);
    if (verifyResult.code !== 0) {
      throw new Error(`pg_verifybackup rejected the restored backup: ${verifyResult.stderr.trim() || verifyResult.stdout.trim()}`);
    }
    return { chain: chain.map((b) => ({ id: b.id, type: b.type, parent_id: b.parent_id })) };
  } finally {
    await fsp.rm(workRoot, { recursive: true, force: true }).catch(() => {});
  }
}

function sqlConfString(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

async function doVerify(repo, options) {
  const manifest = await loadManifest(repo);
  const settings = await effectiveSettings(manifest, options);
  const maxBytes = toInt(settings.max_file_bytes, DEFAULT_MAX_FILE_BYTES);
  const targets = options.backup && options.backup !== 'all'
    ? [manifest.backups.find((b) => b.id === options.backup)].filter(Boolean)
    : manifest.backups;
  const errors = [];
  if (options.backup && options.backup !== 'all' && !targets.length) errors.push(`Backup not found: ${options.backup}`);
  for (const backup of targets) {
    let chain = [];
    try {
      chain = backupChain(manifest, backup);
    } catch (error) {
      errors.push(`Backup ${backup.id}: ${error.message}`);
      continue;
    }
    for (const item of chain) errors.push(...await verifyBackupById(repo, manifest, item, { hash: true }));
    if (options.deep) {
      const deepTarget = path.join(repoPaths(repo).tmp, `verify-${Date.now()}`);
      try {
        await materializeChain(repo, manifest, backup, deepTarget);
      } catch (error) {
        errors.push(`Backup ${backup.id} deep verify failed: ${error.message}`);
      } finally {
        await fsp.rm(deepTarget, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
  errors.push(...await verifyWalArchive(repo, manifest, { hash: true }));
  const walIssues = findWalGaps(
    manifest.wal_archives.filter((w) => isWalSegmentName(w.name)).map((w) => w.name),
    manifest.backups.filter((b) => b.status === 'complete').map((b) => ({ id: b.id, timeline: b.timeline, wal_start_segment: b.wal_start_segment })),
  );
  for (const issue of walIssues) errors.push(`${issue.code}: ${issue.message}`);
  const result = {
    ok: errors.length === 0,
    checked_backups: targets.map((b) => b.id),
    max_file_bytes: maxBytes,
    errors: [...new Set(errors)],
  };
  return result;
}

async function doRestore(repo, options, conn) {
  const targetDir = options['target-dir'];
  if (!targetDir) throw new Error('Restore needs --target-dir.');
  const manifest = await loadManifest(repo);
  const backupId = options.backup && options.backup !== 'latest' ? options.backup : null;
  const backup = backupId
    ? manifest.backups.find((b) => b.id === backupId)
    : manifest.backups.filter((b) => b.status === 'complete').sort((a, b) => new Date(b.finished_at) - new Date(a.finished_at))[0];
  if (!backup) throw new Error(backupId ? `Backup not found: ${backupId}` : 'No complete backup is available to restore.');
  if (options['target-time']) {
    const targetTime = String(options['target-time']);
    if (!/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?([+-]\d{2}(:?\d{2})?|Z)?$/.test(targetTime)) {
      throw new Error(`Invalid --target-time (use e.g. "2026-12-30 07:00:00+00"): ${targetTime}`);
    }
  }

  // Never overwrite existing data.
  try {
    const existing = await fsp.readdir(targetDir);
    if (existing.length > 0) throw new Error(`Refusing to overwrite non-empty target directory: ${targetDir}`);
    await fsp.rmdir(targetDir).catch(() => {});
  } catch (error) {
    if (error.code !== 'ENOENT') {
      if (error.message?.startsWith('Refusing')) throw error;
      throw new Error(`Cannot inspect restore target directory ${targetDir}: ${error.message}`);
    }
  }
  await fsp.mkdir(path.dirname(path.resolve(targetDir)), { recursive: true });

  let result;
  try {
    const materialized = await materializeChain(repo, manifest, backup, targetDir);
    // Drop the partial WAL copy streamed by pg_basebackup; recovery fetches the
    // complete archived segments through restore_command.
    const restoredWalDir = path.join(targetDir, 'pg_wal');
    for (const entry of await fsp.readdir(restoredWalDir, { withFileTypes: true }).catch(() => [])) {
      await fsp.rm(path.join(restoredWalDir, entry.name), { recursive: true, force: true }).catch(() => {});
    }
    const autoConf = [
      '',
      '# K.A.R.N.A. restore settings (added by karna-backup.mjs)',
      `restore_command = ${sqlConfString(`"${process.execPath.replace(/\\/g, '/')}" "${path.join(__dirname, 'karna-backup.mjs').replace(/\\/g, '/')}" wal-get --repo "${path.resolve(repo).replace(/\\/g, '/')}" --wal-file "%f" --target "%p"`)}`,
      `archive_mode = 'off'`,
      `recovery_target_action = 'promote'`,
      `recovery_target_inclusive = 'on'`,
    ];
    if (options['target-time']) {
      autoConf.push(`recovery_target_time = ${sqlConfString(String(options['target-time']).replace('T', ' '))}`);
    }
    if (options.port) {
      autoConf.push(`port = ${toInt(options.port, 5432)}`);
    }
    autoConf.push('');
    await fsp.appendFile(path.join(targetDir, 'postgresql.auto.conf'), autoConf.join('\n'), 'utf8');
    await fsp.writeFile(path.join(targetDir, 'recovery.signal'), '', 'utf8');
    await fsp.rm(path.join(targetDir, 'standby.signal'), { force: true });

    let started = false;
    if (options.start) {
      const pgCtl = await findPgTool('pg_ctl');
      const logFile = path.join(repoPaths(repo).logs, `restored-${backup.id}.log`);
      await runTool(pgCtl, ['start', '-D', targetDir, '-l', logFile, '-w']);
      started = true;
    }
    result = {
      ok: true,
      backup_id: backup.id,
      target_time: options['target-time'] ?? null,
      target_dir: targetDir,
      chain: materialized.chain,
      port: options.port ? toInt(options.port, 5432) : null,
      started,
    };
    if (options['record-test']) {
      await withState(repo, async (state) => {
        state.last_restore_test = {
          at: new Date().toISOString(),
          backup_id: backup.id,
          target_time: options['target-time'] ?? null,
          ok: true,
        };
      });
    }
    await logEvent(repo, 'info', `Restore test/prepare succeeded for backup ${backup.id}`, { target_dir: targetDir, target_time: options['target-time'] ?? null, started });
    return result;
  } catch (error) {
    if (options['record-test']) {
      await withState(repo, async (state) => {
        state.last_restore_test = {
          at: new Date().toISOString(),
          backup_id: backup.id,
          target_time: options['target-time'] ?? null,
          ok: false,
          error: sanitize(error.message, conn),
        };
      }).catch(() => {});
    }
    await logEvent(repo, 'error', `Restore failed for backup ${backup.id}`, { error: sanitize(error.message, conn) });
    throw error;
  }
}

async function doPrune(repo, options) {
  await ensureRepo(repo, options);
  const result = await withState(repo, async (manifest) => pruneRepository(repo, manifest, {
    retentionDays: options['retention-days'] !== undefined ? toInt(options['retention-days'], DEFAULT_RETENTION_DAYS) : undefined,
  }));
  await logEvent(repo, 'info', 'Retention cleanup completed', result);
  return { ok: true, ...result };
}

function computeMissingDates(manifest, options) {
  const asOf = options['as-of'] ? String(options['as-of']) : (() => {
    const p = istParts(new Date());
    return p.hour < 6 ? addDays(p.date, -1) : p.date;
  })();
  const dates = manifest.backups.filter((b) => b.status === 'complete').map((b) => b.date);
  return { as_of: asOf, present_dates: [...new Set(dates)].sort(), missing_dates: findMissingDates(dates, asOf) };
}

async function doStatus(repo, options) {
  const manifest = await loadManifest(repo);
  const settings = await effectiveSettings(manifest, options);
  const dates = computeMissingDates(manifest, options);
  const backups = manifest.backups.slice().sort((a, b) => new Date(b.finished_at) - new Date(a.finished_at)).map((b) => ({
    id: b.id,
    date: b.date,
    type: b.type,
    parent_id: b.parent_id,
    finished_at: b.finished_at,
    chunks: b.chunk_count ?? b.chunks?.length ?? 0,
    max_chunk_bytes: b.max_chunk_bytes ?? null,
    total_bytes: b.total_bytes ?? 0,
  }));
  return {
    repo: path.resolve(repo),
    settings,
    backups,
    wal_segments: manifest.wal_archives.filter((w) => isWalSegmentName(w.name)).length,
    total_storage_bytes: backups.reduce((sum, b) => sum + b.total_bytes, 0) + manifest.wal_archives.reduce((sum, w) => sum + w.size, 0),
    ...dates,
    failed_jobs: manifest.failed_jobs.length,
    wal_failures: manifest.wal_failures.length,
    last_retention: manifest.last_retention,
    last_restore_test: manifest.last_restore_test,
  };
}

async function doMonitor(repo, options) {
  const manifest = await loadManifest(repo);
  const settings = await effectiveSettings(manifest, options);
  const maxBytes = toInt(settings.max_file_bytes, DEFAULT_MAX_FILE_BYTES);
  const issues = [];
  const warnings = [];
  const complete = manifest.backups.filter((b) => b.status === 'complete').sort((a, b) => new Date(b.finished_at) - new Date(a.finished_at));
  const latest = complete[0] || null;
  const maxAgeHours = toInt(options['max-age-hours'], 26);
  const asOf = options['as-of'] || null;

  if (!latest) {
    issues.push({ code: 'no_backups', message: 'No successful backup exists in the repository.', hint: 'Run: node scripts/backup/karna-backup.mjs backup --repo <repo>' });
  } else {
    const ageHours = (Date.now() - new Date(latest.finished_at).getTime()) / 3600_000;
    if (ageHours > maxAgeHours) {
      issues.push({ code: 'backup_stale', message: `Last successful backup ${latest.id} is ${ageHours.toFixed(1)} hours old (limit ${maxAgeHours}).`, hint: 'Run a backup now and check the scheduled task.' });
    }
  }

  const dateInfo = computeMissingDates(manifest, asOf ? { 'as-of': asOf } : {});
  if (dateInfo.missing_dates.length) {
    issues.push({ code: 'missing_backup_dates', message: `No backup was recorded for: ${dateInfo.missing_dates.join(', ')}`, hint: 'Check missed scheduled runs; WAL archiving preserves recovery for those dates.' });
  }

  // File sizes, checksums, chain dependencies.
  for (const backup of complete) {
    try {
      backupChain(manifest, backup);
    } catch (error) {
      issues.push({ code: 'broken_chain', message: `Backup ${backup.id}: ${error.message}`, hint: 'Restore a different chain or recover the missing parent directory.' });
    }
    for (const error of await verifyBackupById(repo, manifest, backup, { hash: options['skip-hash'] ? false : true })) {
      issues.push({ code: 'backup_corrupt', message: error, hint: 'Check the backup disk and restore from a verified copy.' });
    }
    if (backup.max_chunk_bytes != null && backup.max_chunk_bytes > maxBytes) {
      issues.push({ code: 'backup_size_limit', message: `Backup ${backup.id} has a chunk above the ${maxBytes} byte limit.`, hint: 'Re-run the backup with splitting enabled.' });
    }
  }
  for (const error of await verifyWalArchive(repo, manifest, { hash: options['skip-hash'] ? false : true })) {
    issues.push({ code: 'wal_corrupt', message: error, hint: 'Restore the WAL file from a replica or backup copy.' });
  }
  const walNames = manifest.wal_archives.filter((w) => isWalSegmentName(w.name)).map((w) => w.name);
  for (const issue of findWalGaps(walNames, complete.map((b) => ({ id: b.id, timeline: b.timeline, wal_start_segment: b.wal_start_segment })))) {
    issues.push({ code: issue.code, message: issue.message, hint: 'Check archive_command and pg_stat_archiver; missing WAL breaks PITR.' });
  }
  if (manifest.wal_failures.length) {
    issues.push({ code: 'wal_archive_failures', message: `${manifest.wal_failures.length} WAL archive failure(s): ${manifest.wal_failures.slice(-3).map((f) => `${f.file}: ${f.error}`).join(' | ')}`, hint: 'Fix the archive destination/permissions; PostgreSQL will retry archiving.' });
  }
  const lastFailure = manifest.failed_jobs.slice().sort((a, b) => new Date(b.failed_at) - new Date(a.failed_at))[0];
  if (lastFailure && (!latest || new Date(lastFailure.failed_at) > new Date(latest.finished_at))) {
    issues.push({ code: 'backup_failed', message: `Latest backup job failed at ${lastFailure.failed_at}: ${lastFailure.error}`, hint: 'Run backup with --retries and check the log.' });
  }
  if (manifest.last_restore_test) {
    if (!manifest.last_restore_test.ok) {
      issues.push({ code: 'restore_test_failed', message: `Last restore test failed at ${manifest.last_restore_test.at}: ${manifest.last_restore_test.error || 'unknown error'}`, hint: 'Fix the restore failure and run the restore test again.' });
    } else {
      const maxRestoreAgeDays = toInt(options['restore-test-days'], 30);
      const age = (Date.now() - new Date(manifest.last_restore_test.at).getTime()) / 86400_000;
      if (age > maxRestoreAgeDays) {
        issues.push({ code: 'restore_test_stale', message: `Last successful restore test is ${age.toFixed(1)} days old (limit ${maxRestoreAgeDays}).`, hint: 'Run restore --record-test into an isolated directory.' });
      }
    }
  } else {
    warnings.push({ code: 'restore_test_missing', message: 'No restore test is recorded yet.', hint: 'Run restore --record-test against an isolated directory.' });
  }

  let diskFreeBytes = null;
  try {
    const stats = await fsp.statfs(repo);
    diskFreeBytes = Number(stats.bavail) * Number(stats.bsize);
    const minFree = toInt(options['min-free-bytes'], 2 * 1024 * 1024 * 1024);
    if (diskFreeBytes < minFree) {
      issues.push({ code: 'disk_space_low', message: `Free space on the backup volume is ${Math.round(diskFreeBytes / MIB)} MiB (minimum ${Math.round(minFree / MIB)} MiB).`, hint: 'Free disk space or move the repository to a larger external disk.' });
    }
  } catch (error) {
    warnings.push({ code: 'disk_space_unknown', message: `Could not read free disk space: ${error.message}` });
  }

  const totalStorage = complete.reduce((sum, b) => sum + (b.total_bytes || 0), 0) + manifest.wal_archives.reduce((sum, w) => sum + w.size, 0);
  const report = {
    ok: issues.length === 0,
    checked_at: new Date().toISOString(),
    repo: path.resolve(repo),
    latest_backup: latest ? { id: latest.id, date: latest.date, type: latest.type, finished_at: latest.finished_at } : null,
    max_file_bytes: maxBytes,
    largest_chunk_bytes: complete.reduce((max, b) => Math.max(max, b.max_chunk_bytes || 0), 0),
    total_storage_bytes: totalStorage,
    wal_segments: walNames.length,
    ...dateInfo,
    disk_free_bytes: diskFreeBytes,
    issues,
    warnings,
  };
  await fsp.mkdir(repoPaths(repo).logs, { recursive: true });
  await fsp.writeFile(path.join(repoPaths(repo).logs, `monitor-${Date.now()}.json`), `${JSON.stringify(report, null, 2)}\n`, 'utf8').catch(() => {});
  return report;
}

function printResult(result) {
  console.log(JSON.stringify(result, null, 2));
}

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  const repo = path.resolve(options.repo ? String(options.repo) : DEFAULT_REPO);
  const conn = resolveConnection(options);
  const base = { repo, ...options };
  try {
    switch (command) {
      case 'backup': {
        const result = await doBackupWithRetries(repo, base, conn);
        printResult(result);
        break;
      }
      case 'wal-push': {
        const result = await doWalPush(repo, base, conn);
        printResult(result);
        break;
      }
      case 'wal-get': {
        const result = await doWalGet(repo, base);
        if (!result.ok) process.exitCode = 1;
        break;
      }
      case 'verify': {
        const result = await doVerify(repo, base);
        printResult(result);
        if (!result.ok) process.exitCode = 1;
        break;
      }
      case 'prune': {
        printResult(await doPrune(repo, options));
        break;
      }
      case 'status': {
        printResult(await doStatus(repo, options));
        break;
      }
      case 'list': {
        const status = await doStatus(repo, options);
        printResult(status.backups);
        break;
      }
      case 'monitor': {
        const report = await doMonitor(repo, options);
        printResult(report);
        if (!report.ok) process.exitCode = 1;
        break;
      }
      case 'restore': {
        const result = await doRestore(repo, base, conn);
        printResult(result);
        break;
      }
      default:
        console.error('Usage: karna-backup.mjs <backup|wal-push|wal-get|verify|prune|status|list|monitor|restore> [options]');
        process.exitCode = 2;
    }
  } catch (error) {
    console.error(`[karna-backup] ${sanitize(error.message, conn)}`);
    process.exitCode = 1;
  }
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  await main();
}
