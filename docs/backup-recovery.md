# K.A.R.N.A. PostgreSQL 18 Backup & Recovery

## Summary

- Engine: **native PostgreSQL 18 tools** through `scripts/backup/karna-backup.mjs`.
- Backup chain: initial **full** `pg_basebackup` + daily **incremental** `pg_basebackup --incremental=<parent backup_manifest>`.
- WAL: continuous archiving via `archive_command` (`wal-push`). Each backup forces one WAL switch (`pg_switch_wal`) and waits until the backup stop segment is archived before it is recorded; only complete archived segments are stored in `wal/` (the partial WAL copy inside the base backup is never used as an archive source).
- Restore: `pg_combinebackup` + `pg_verifybackup`, then PITR with `restore_command` (`wal-get`) and `recovery.signal`.
- File-size cap: every backup chunk, WAL file and manifest is checked against **85 MiB (89,128,960 bytes)**, strictly below 90 MB. A backup is split into `part-NNNN.bin` chunks of at most the cap and fails loudly if a file cannot satisfy the cap. No data is ever discarded to meet the cap.
- Retention: **30 days** by default. Expired backups and only the WAL older than the oldest retained backup are removed. Ancestors of retained incrementals are always kept.
- Repository: separate disk, default `E:/KarnaBackups/karna-pg` (override with `KARNA_BACKUP_REPO` or `--repo`). The legacy `.database-backups` dumps and `dbBackup/` RAR parts are not touched.

### pgBackRest blocker

pgBackRest is not installed on this Windows host and has no Windows server package via `winget` (Windows is not a supported pgBackRest server platform). The native PostgreSQL 18 toolchain above provides the same required capabilities (full, daily incremental, WAL archiving, PITR, compression via gzip, verification, retention, manifests, checksums) without a custom database version-control layer.

### Live-cluster blocker

The live cluster (port 5433, `.pgdata`) currently runs with `archive_mode=off` and `archive_command=(disabled)`. It must be changed once and restarted:

```powershell
# Review first, then run manually (not run automatically by this work):
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\backup\enable-wal-archiving.ps1 -Repo E:\KarnaBackups\karna-pg -Port 5433 -User postgres -Database karna_rebuild
# Restart the PostgreSQL service/cluster so archive_mode and summarize_wal take effect, e.g.:
pg_ctl restart -D .pgdata -m fast
```

`ALWAYS`/`wal_level=replica`, `archive_mode=on`, `archive_command`, `summarize_wal=on`, `max_wal_senders=4` and `archive_timeout=5min` are set through `ALTER SYSTEM`. **No live PostgreSQL setting, live database row, or existing backup was modified during this work.** Until the live restart happens, WAL archiving and incremental backups cannot run against port 5433.

## Repository layout

```
<repo>/
  manifest.json                 backup IDs, dates, types, sizes, checksums, parent chain, WAL index, failures
  backups/<id>/chunks/part-*.bin split, gzip-compressed tar chunks (<= 85 MiB)
  backups/<id>/backup_manifest  PostgreSQL backup manifest of that backup (parent for next incremental)
  wal/<segment>                 archived 16 MB WAL segments, .backup label files and history files
  logs/backup.log               JSON-line operation log; daily-*.log from wrapper; monitor-*.json reports
  tmp/                          staging/restore work only (cleaned after each job)
```

`manifest.json` holds: `settings` (`max_file_bytes`, `retention_days`, `full_interval_days`), `backups[]` (`id`, `date`, `type`, `status`, `parent_id`, LSN/WAL range, `chunks[]` with size + sha256, `total_bytes`, `chunk_count`, `max_chunk_bytes`, `source`), `wal_archives[]` (name, timeline, size, sha256, source), `failed_jobs[]`, `wal_failures[]`, `last_retention`, `last_restore_test`. No backup record is written for a failed job.

Date handling uses IST dates (`Asia/Kolkata`). `status`/`monitor` report `present_dates`, `missing_dates` and `as_of`; a successful incremental or full counts for that date. Missing daily jobs are reported separately from WAL continuity: `verify` and `monitor` check WAL gaps from every backup start segment to the latest archived WAL. A gap in WAL is never hidden by missing daily increments.

## Daily operation

```powershell
# Full/incremental is chosen automatically (full weekly, incremental otherwise):
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\backup-db.ps1 -Repo E:\KarnaBackups\karna-pg -Retries 3 -VerifyDeep

# Equivalent direct CLI commands:
node scripts/backup/karna-backup.mjs backup --repo E:/KarnaBackups/karna-pg --type auto --retries 3
node scripts/backup/karna-backup.mjs verify --repo E:/KarnaBackups/karna-pg [--backup <id>] [--deep]
node scripts/backup/karna-backup.mjs monitor --repo E:/KarnaBackups/karna-pg
node scripts/backup/karna-backup.mjs status --repo E:/KarnaBackups/karna-pg [--as-of YYYY-MM-DD]
node scripts/backup/karna-backup.mjs list --repo E:/KarnaBackups/karna-pg
node scripts/backup/karna-backup.mjs prune --repo E:/KarnaBackups/karna-pg [--retention-days 30]
```

Scheduled task registration (review first; not executed): `scripts/backup/register-scheduled-task.ps1` registers daily `02:30` execution with `-VerifyDeep`. The CLI takes a job lock so overlapping runs do not corrupt the repository, and retries failed backup jobs (`--retries`, `--retry-delay-ms`). Stale locks older than 6 hours are reclaimed.

`backup-db.ps1` writes output to `<repo>/logs/daily-YYYYMMDD.log`. Existing `scripts/backup-db.ps1` users keep the same command name.

### Monitoring and exit codes

`monitor` exits `1` when `ok=false`. Issues include: `no_backups`, `backup_stale` (default 26 h), `missing_backup_dates`, `broken_chain`, `backup_corrupt`, `backup_size_limit`, `wal_corrupt`, `wal_gap`, `wal_archive_failures`, `backup_failed`, `restore_test_failed`, `restore_test_stale`, `disk_space_low` (default min free 2 GiB). Warnings (for example no restore test yet) do not fail monitoring. Total storage is reported separately (`total_storage_bytes`) from the per-file limit (`max_file_bytes`, `largest_chunk_bytes`). `monitor-<timestamp>.json` reports are stored under `logs/`.

## Restore, PITR and migration

```powershell
# Restore latest chain into a NEW empty directory (never overwrites non-empty targets):
node scripts/backup/karna-backup.mjs restore --repo E:/KarnaBackups/karna-pg --target-dir D:/restore/karna --port 5434 --record-test
# Point-in-time restore (UTC or offset timestamp):
node scripts/backup/karna-backup.mjs restore --repo E:/KarnaBackups/karna-pg --backup <id|latest> --target-time "2026-12-30 07:00:00+00" --target-dir D:/restore/karna-pitr --port 5434 --record-test
# Optional: let the CLI start the restored cluster after preparing it:
node scripts/backup/karna-backup.mjs restore ... --start
```

The restore command always verifies chunk sizes/checksums, WAL archive checksums, WAL continuity and backup manifests **before** writing anything. It extracts the chain, runs `pg_combinebackup` for incremental chains, runs `pg_verifybackup`, refuses a non-empty target directory, writes `postgresql.auto.conf` (`restore_command`, `archive_mode=off`, `recovery_target_action=promote`) and creates `recovery.signal`. `--record-test` stores the result in `manifest.json` for monitoring.

Manual start of a prepared restore directory: `pg_ctl start -D D:/restore/karna -l <log> -w`, then confirm `SELECT NOT pg_is_in_recovery()` and query the application database. For migration, copy the repository directory to the new server (same relative layout is not required; pass `--repo` and keep the CLI path or update the `restore_command` written into `postgresql.auto.conf`), restore with `--backup latest`, and start PostgreSQL 18. No original server is needed; WAL retrieval only reads the repository.

### UI backup/restore note

The in-app System → Database backup/restore feature (`backend/src/services/dbBackup.service.js`) still creates one `pg_dump -Fc` file per manual click. That is a manual logical dump independent of the automated repository; it can exceed 90 MB. The automated backup system above is the compliant daily backup path. Keep the UI feature for ad-hoc clones/restores.

## Credentials

- `PGPASSWORD` is passed only through the child-process environment for `pg_basebackup`; passwords are never written to manifests, logs, or command lines and are scrubbed from error text.
- `backend/.env` is read only to resolve `KARNA_DATABASE_URL`; `.env` and `.env.*` are ignored by git.

## Automated tests

```powershell
node --test --test-concurrency=1 scripts/backup/tests/backup.test.mjs
```

The suite starts its own PostgreSQL 18 cluster in the OS temp folder, with `archive_mode=on` and `summarize_wal=on`, on free localhost ports. It never connects to the live cluster. Coverage:

1. Initial full backup, manifest/checksums, size cap, monitoring.
2. Daily incremental chain, multiple missed backup dates (detected without breaking WAL continuity), full chain restore.
3. File-size cap splitting (17 MiB test cap above the 16 MiB WAL segment size, with ~24 MB of data), per-chunk validation, restore.
4. Corrupted chunk, corrupted WAL, missing WAL file and WAL gap detection; restore refuses corrupted data.
5. PITR to a timestamp (before/after markers), promotion, `--record-test`.
6. Retention cleanup with expired chain removal, ancestor preservation and WAL pruning.
7. Deep verification (`pg_combinebackup` + `pg_verifybackup`) of an incremental chain.
8. Failed backup job with retries: failure records, no fake backup, recovery on next run.
9. WAL archive failure recording and monitoring.
10. Monitor missing dates and low disk space.
11. Restore refusal on a non-empty target.
12. Migration to a new server while the source cluster is stopped, including roles and permissions.

Set `KARNA_KEEP_TEST_DATA=1` to keep the temp root for inspection. `KARNA_PG_BIN` overrides the PostgreSQL bin directory.
