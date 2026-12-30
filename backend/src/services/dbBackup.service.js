import { spawn } from 'node:child_process';
import { access, mkdir, readdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { config, PROJECT_DIR } from '../config.js';
import { HttpError } from '../lib/errors.js';

const BACKUP_DIR = path.resolve(process.env.KARNA_BACKUP_DIR || path.join(PROJECT_DIR, '.database-backups'));
const BACKUP_NAME = /^karna-[A-Za-z0-9-]+\.dump$/;
export const RESTORE_CONFIRMATION = 'RESTORE DATABASE';
const POSTGRES_BIN_CANDIDATES = [
  'C:\\Program Files\\PostgreSQL\\18\\bin',
  'C:\\Program Files\\PostgreSQL\\17\\bin',
  'C:\\Program Files\\PostgreSQL\\16\\bin',
];

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function resolvePostgresTool(name, envName) {
  const candidates = [
    process.env[envName],
    ...POSTGRES_BIN_CANDIDATES.map((dir) => path.join(dir, `${name}.exe`)),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (await exists(candidate)) return candidate;
  }
  return name;
}

function parseDatabaseUrl() {
  const url = new URL(config.databaseUrl);
  return {
    host: url.hostname,
    port: url.port || '5432',
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.replace(/^\//, '')),
  };
}

function timestamp() {
  const now = new Date();
  const pad = (value, size = 2) => String(value).padStart(size, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${pad(now.getMilliseconds(), 3)}`;
}

function runTool(tool, args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(tool, args, {
      env: { ...process.env, ...extraEnv },
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', (error) => reject(new Error(`Could not start ${path.basename(tool)}: ${error.message}`)));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function backupPathFor(fileName) {
  if (typeof fileName !== 'string' || path.basename(fileName) !== fileName || !BACKUP_NAME.test(fileName)) {
    throw new HttpError(400, 'Invalid backup file name.');
  }
  const root = path.resolve(BACKUP_DIR);
  const resolved = path.resolve(BACKUP_DIR, fileName);
  if (!resolved.startsWith(`${root}${path.sep}`)) {
    throw new HttpError(400, 'Invalid backup file path.');
  }
  return resolved;
}

async function pruneOldBackups(keepFiles = []) {
  try {
    const keep = new Set(keepFiles);
    const names = await readdir(BACKUP_DIR);
    for (const name of names) {
      if (!BACKUP_NAME.test(name) || keep.has(name)) continue;
      await unlink(path.join(BACKUP_DIR, name)).catch(() => {});
    }
  } catch {
    // Backup succeeded; pruning is best effort.
  }
}

async function dumpDatabase(backupPath) {
  const db = parseDatabaseUrl();
  if (!db.database) throw new HttpError(500, 'Database name is missing from KARNA_DATABASE_URL.');
  const pgDump = await resolvePostgresTool('pg_dump', 'KARNA_PG_DUMP');
  await mkdir(BACKUP_DIR, { recursive: true });
  const result = await runTool(
    pgDump,
    ['-h', db.host, '-p', db.port, '-U', db.user, '-Fc', '-f', backupPath, db.database],
    { PGPASSWORD: db.password },
  );
  if (result.code !== 0) {
    await unlink(backupPath).catch(() => {});
    throw new HttpError(500, `pg_dump failed with exit code ${result.code}${result.stderr.trim() ? `: ${result.stderr.trim()}` : ''}`);
  }
}

export async function createDatabaseBackup() {
  const fileName = `karna-${timestamp()}.dump`;
  const backupPath = path.join(BACKUP_DIR, fileName);
  const createdAt = new Date().toISOString();
  await dumpDatabase(backupPath);
  await pruneOldBackups([fileName]);
  return { ok: true, file: fileName, created_at: createdAt };
}

export async function listDatabaseBackups() {
  await mkdir(BACKUP_DIR, { recursive: true });
  const names = await readdir(BACKUP_DIR);
  const backups = [];
  for (const name of names) {
    if (!BACKUP_NAME.test(name)) continue;
    try {
      const info = await stat(path.join(BACKUP_DIR, name));
      if (!info.isFile()) continue;
      backups.push({
        file: name,
        size_bytes: info.size,
        modified_at: info.mtime.toISOString(),
      });
    } catch {
      // Skip files that disappear while listing.
    }
  }
  backups.sort((a, b) => new Date(b.modified_at) - new Date(a.modified_at));
  return backups;
}

async function verifyBackupFile(fileName) {
  const fullPath = backupPathFor(fileName);
  let info;
  try {
    info = await stat(fullPath);
  } catch {
    throw new HttpError(404, 'Backup file not found.');
  }
  if (!info.isFile() || info.size === 0) {
    throw new HttpError(422, 'Backup file is empty or not a regular file.');
  }
  const pgRestore = await resolvePostgresTool('pg_restore', 'KARNA_PG_RESTORE');
  const result = await runTool(pgRestore, ['--list', fullPath]);
  if (result.code !== 0) {
    throw new HttpError(422, `Backup verification failed: ${result.stderr.trim() || 'pg_restore could not read the archive.'}`);
  }
  const lines = result.stdout.split(/\r?\n/).map((line) => line.trim());
  const hasHeader = lines.some((line) => /^;\s*Archive created at/i.test(line));
  const tableDataCount = lines.filter((line) => /\bTABLE DATA\b/.test(line)).length;
  const tableCount = lines.filter((line) => /\bTABLE\b/.test(line) && !/\bTABLE DATA\b/.test(line)).length;
  if (!hasHeader || tableCount === 0 || tableDataCount === 0) {
    throw new HttpError(422, 'Backup verification failed: the archive has no table data.');
  }
  return { fullPath, info, tableCount, tableDataCount };
}

export async function verifyDatabaseBackup(fileName) {
  const verified = await verifyBackupFile(fileName);
  return {
    ok: true,
    file: fileName,
    size_bytes: verified.info.size,
    tables: verified.tableCount,
    table_data: verified.tableDataCount,
  };
}

export async function restoreDatabaseBackup({ file, confirm, onProgress = null } = {}) {
  if (typeof confirm !== 'string' || confirm.trim().toUpperCase() !== RESTORE_CONFIRMATION) {
    throw new HttpError(400, `Restore refused. Type "${RESTORE_CONFIRMATION}" to confirm.`);
  }
  const report = (stage, message) => {
    if (typeof onProgress === 'function') onProgress(stage, message);
  };

  // Verify the archive completely before making any change to current data.
  report('verifying', 'Verifying the backup file before any change.');
  const verified = await verifyBackupFile(file);
  const db = parseDatabaseUrl();
  if (!db.database) throw new HttpError(500, 'Database name is missing from KARNA_DATABASE_URL.');
  const pgRestore = await resolvePostgresTool('pg_restore', 'KARNA_PG_RESTORE');

  // Save the current state first so an operator can undo a restore.
  report('saving_safety', 'Saving a safety backup of the current database.');
  const safetyFile = `karna-${timestamp()}-pre-restore.dump`;
  const safetyPath = path.join(BACKUP_DIR, safetyFile);
  await dumpDatabase(safetyPath);

  report('restoring', 'Restoring data from the verified backup.');
  const result = await runTool(
    pgRestore,
    [
      '-h', db.host,
      '-p', db.port,
      '-U', db.user,
      '-d', db.database,
      '--clean',
      '--if-exists',
      '--no-owner',
      '--no-privileges',
      '--single-transaction',
      '--exit-on-error',
      verified.fullPath,
    ],
    { PGPASSWORD: db.password, PGOPTIONS: '-c lock_timeout=15000' },
  );
  if (result.code !== 0) {
    throw new HttpError(500, `Database restore failed. The transaction was rolled back and current data was not replaced.${result.stderr.trim() ? ` ${result.stderr.trim()}` : ''}`);
  }

  await pruneOldBackups([file, safetyFile]);
  report('complete', 'Restore complete.');
  return {
    ok: true,
    restored_file: file,
    safety_backup: safetyFile,
    verified_tables: verified.tableCount,
    verified_table_data: verified.tableDataCount,
  };
}
