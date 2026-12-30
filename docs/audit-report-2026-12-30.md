# K.A.R.N.A. Full Audit & PostgreSQL Backup Implementation — 2026-12-30

This report records work actually executed on 2026-12-30. The live PostgreSQL
cluster (port 5433, `karna_rebuild`), the live API/frontend (8787/5170) and the
existing `.database-backups` dumps were **not modified**; all backup/restore
tests ran on isolated temporary PostgreSQL 18 clusters and free ports.

## 1. Issues identified

| Area | Finding | Severity |
| --- | --- | --- |
| Backup | Only a single `pg_dump -Fc` per day (~644 MB dump), keep-only-newest in `backup-db.ps1`; no WAL archiving, no incremental chain, no PITR, no manifests/checksums, no verification, no restore test, no monitoring. | High |
| Backup | Live cluster had `archive_mode=off`, `archive_command=(disabled)`; `summarize_wal` default `off`; incremental/WAL/PITR impossible until restart. | High (blocker) |
| Backup | `pgBackRest` is not available for Windows PostgreSQL servers (no package/binary on this host). | Blocker |
| Security | `backend/.env` (database URL, encryption key, admin password hash, broker/trading settings) was tracked in git; `.gitignore` only ignored `.env.*`, not `.env`; `dbBackup/` (614 MB RAR parts) not ignored. | High |
| Reliability | `server.js` started all schedulers even when the DB ping failed or startup mode failed, contradicting `docs/audit-remediation.md`. | High |
| Security | API responses had no `X-Content-Type-Options`, frame, referrer, permissions or no-store headers. | Medium |
| Performance | `resolveSession` wrote `sessions.last_seen_at` on every authenticated request. | Medium |
| Reliability | `migrate.js` had no lock: two concurrent runs could apply the same migration at once. | Medium |
| Operations | UI manual backup creates one `pg_dump -Fc` file that can exceed 90 MB. | Low / documented |

Earlier audit findings in `docs/audit-remediation.md` were re-reviewed: API write
routes use `requireAuth` with CSRF on state-changing requests; backend/frontend
`npm audit` were clean (0 vulnerabilities) and focused backend tests passed.

## 2. Backup architecture implemented

Native PostgreSQL 18 tools via `scripts/backup/karna-backup.mjs` (pgBackRest is
unavailable on Windows; no custom database version-control layer was added):

- **Full**: `pg_basebackup -Fp -X stream --manifest-checksums=SHA256 -c fast` into staging, gzip-tar stream split into chunks.
- **Incremental**: `pg_basebackup --incremental=<parent backup_manifest>` daily; chain depth verified by restore.
- **WAL archiving**: `archive_mode=on`, `archive_command` calls `karna-backup.mjs wal-push`; every WAL segment, `.backup` label and history file is checksummed and stored. Each backup forces `pg_switch_wal()` and waits until its stop segment is archived before it is recorded (backups fail clearly if `archive_mode`/`summarize_wal` are off).
- **File-size cap**: default 85 MiB (89,128,960 bytes), strictly below 90 MB. Chunks, WAL files and backup manifests are verified against the cap; oversized files fail the job, never truncate data. Total storage is reported separately.
- **Manifest**: `manifest.json` with backup IDs, IST date, type, parent, LSN/WAL range, chunks (size + SHA-256), total/max size, WAL index, failed jobs, WAL failures, last retention and last restore test. Atomic writes with Windows rename retries.
- **Retention**: 30 days; expired backups and WAL older than the oldest retained backup are removed; ancestors of retained incrementals are always kept; newest backup is never pruned.
- **Restore**: verifies chunk/WAL checksums, sizes, manifests and WAL continuity before writing; refuses non-empty targets; extracts, verifies (`pg_verifybackup`), combines incrementals (`pg_combinebackup`), clears partial `pg_wal`, writes `postgresql.auto.conf` + `recovery.signal`; supports `--target-time`, `--port`, `--start`, `--record-test`.
- **Monitoring**: `monitor` exits 1 on issues: stale/missing backups, missing dates, broken chain, corrupt chunk/WAL, WAL gaps, WAL archive failures, failed jobs, failed/stale restore tests, low disk space; writes JSON reports and actionable hints.
- **Operations**: `scripts/backup-db.ps1` wraps backup + verify + monitor for a daily task (existing `.database-backups` untouched); `scripts/backup/register-scheduled-task.ps1` and `scripts/backup/enable-wal-archiving.ps1` are provided but **not executed**.

## 3. Bugs fixed

1. WAL archive rejected PostgreSQL's `.backup` label files (`0000...backup`), blocking the archiver and leaving false WAL gaps. Now accepted, stored, checksummed and logged.
2. CLI JSON output was polluted by informational log lines on stdout; logs now go to file, warnings/errors to stderr, stdout stays valid JSON.
3. GNU tar on Windows received backslash paths for `-C`, failing extraction and hanging; paths are converted to forward slashes, and extraction now detects early tar exit instead of hanging on `drain`/EPIPE.
4. Restored `pg_wal` partial segments streamed by `pg_basebackup` were mixed with completed archived WAL, causing checksum collisions/partial WAL risk. Base-backup WAL is no longer registered into the archive; backups force a WAL switch and wait for the complete archived stop segment; restores clear `pg_wal` and fetch complete segments via `restore_command`.
5. WAL segment names produced lowercase hex from LSNs and gap checks while PostgreSQL file names are uppercase, causing valid segments (e.g. `...000A`) to be reported missing; all generated names are normalized uppercase.
6. `findWalGaps` did not report backups whose entire timeline had no archived WAL; now always checked.
7. Windows `rename` EPERM while replacing `manifest.json` under a concurrent reader (archive command / polling) caused WAL archive failures; atomic manifest save retries EPERM/EACCES/EBUSY, and single-backup restore directory rename retries then falls back to copy.
8. `restore_command` and the WAL archiving script now use the absolute `node` executable path, so recovery and archiving do not depend on the PostgreSQL service/PATH containing Node.
9. Preflight and failed-backup accounting: archive-mode/summarize_wal checks and connection failures occur inside the job try/catch, so retries and `failed_jobs` records are consistent and no fake backup is recorded.
10. Invalid `--target-time` is rejected before touching the restore target.

## 4. Files modified

- `backend/src/server.js` — schedulers start only when DB ping, startup mode and strategy bootstrap succeed; API stays up to report readiness; log promise handled.
- `backend/src/app.js` — security headers (`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, `Cross-Origin-Opener-Policy: same-origin`, `Cache-Control: no-store` on `/api`).
- `backend/src/services/auth.service.js` — session `last_seen_at` writes throttled to at most once per 5 minutes per session.
- `backend/src/scripts/migrate.js` — PostgreSQL advisory lock (`pg_advisory_lock(hashtext('karna_schema_migrations'))`) around migrations.
- `.gitignore` — ignores `.env`, `.env.*` (except `.env.example`), `dbBackup/`, `.database-backups/`; removed `backend/.env` from git tracking (`git rm --cached`; local file preserved); tracked `backups/` source snapshots left tracked.
- `scripts/backup-db.ps1` — replaced keep-only-newest pg_dump script with wrapper around the new CLI (backup, verify, optional deep verify, monitor, log file; existing dumps untouched).

## 5. New files

- `scripts/backup/karna-backup.mjs` — PostgreSQL 18 full/incremental/WAL backup, verify, prune, status, list, monitor, restore/PITR CLI (~1,380 lines).
- `scripts/backup/tests/backup.test.mjs` — automated integration suite on an isolated temporary PostgreSQL 18 cluster.
- `scripts/backup/enable-wal-archiving.ps1` — applies `ALTER SYSTEM` WAL settings (manual run; requires PostgreSQL restart).
- `scripts/backup/register-scheduled-task.ps1` — daily scheduled-task registration (manual run, not executed).
- `docs/backup-recovery.md` — architecture, operations, commands, monitoring, restore/migration, tests, blockers.
- `docs/audit-report-2026-12-30.md` — this report.

## 6. Database changes

- No schema migration, row change, role change or configuration change was made to the live database or cluster (port 5433). No live backup or restore was run. Existing `.database-backups` files and `dbBackup/` RAR parts are untouched.
- Test-only databases/clusters were created in the OS temp folder and removed after tests (temporary `kpgtest`/`kpgtest2` experiment folders were also removed).

## 7. Backup sizes achieved (isolated test cluster)

- Default cap: 85 MiB (89,128,960 bytes) per file — enforced on every chunk, WAL file and manifest; verified in tests.
- Test full backup: 1 chunk, ~4.46 MB (small test DB).
- Test incremental backups: 1 chunk, ~0.1–0.17 MB, with parent chain recorded.
- Splitting test: ~24 MB table, 17 MiB cap → backup split into multiple chunks, each ≤ 17 MiB, all restoring correctly.
- WAL segments: 16 MiB each, individually allowed below the 85 MiB cap.
- A production first full backup has **not** been taken (blocked on enabling WAL archiving + restarting the live cluster and confirming the external disk); the cap guarantees it will be split into files ≤ 85 MiB and total storage is monitored separately.

## 8. Recovery and test results

Executed with `node --test --test-concurrency=1 scripts/backup/tests/backup.test.mjs` against isolated clusters (source on a free localhost port, restored clusters on separate free ports):

Final run: **12 tests, 12 passed, 0 failed** (253 s, `EXIT=0`):

1. Initial full backup: manifest/date/checksums/chunk sizes, shallow verify, monitor OK.
2. Daily incremental chain + multiple missing backup dates detected while WAL stays continuous; full chain restored and row count matched.
3. Corrupted chunk, corrupted WAL, missing WAL file and WAL gap detected; monitor flags `backup_corrupt`; restore refuses corrupted backup; non-empty target refused.
4. PITR to a timestamp: `marker_before` present, `marker_after` absent, row count exact, promoted; `last_restore_test` recorded OK.
5. Retention (`--retention-days 0`): expired chain removed, full2 + ancestor increment kept, old WAL pruned, verify OK.
6. Deep verify of an incremental chain (`pg_combinebackup` + `pg_verifybackup`) OK.
7. Failed backup job on closed port with `--retries 1`: both attempts recorded in `failed_jobs`, no fake backup record, monitor flags `backup_failed`; next incremental succeeds and clears failures.
8. Invalid `wal-push`: failure recorded and monitor flags `wal_archive_failures`.
9. Monitor reports missing backup dates and low disk space.
10. Restore refuses non-empty target and leaves file intact.
11. File-size cap splitting: ~24 MB table with 17 MiB cap → multiple chunks, all ≤ cap, verify OK, split backup restored with exact row/blob sizes.
12. Migration while original cluster stopped: latest split full restored on a new port, `pg_is_in_recovery()=false`, row/blob counts exact, role `karna_app_test` can log in and read, write denied by permissions.

Focused backend tests after security/startup/migration changes:
`node --test tests/startupMode.test.js tests/intelligenceUpgrade.test.js tests/charges.test.js tests/indicators.test.js tests/riskFixes.test.js` → **40 passed, 0 failed**.
Syntax checks (`node --check`) passed for all changed backend/CLI/test files.

## 9. Security and performance improvements

- Credentials: `.env` untracked and ignored; `PGPASSWORD` passed only via child environment; passwords scrubbed from errors/logs; restore command uses quoted absolute paths.
- API hardening headers added; API responses are non-cacheable.
- Startup fails safe: no schedulers/workers on DB, startup-mode or strategy-bootstrap failure.
- Session write amplification removed (5-minute throttle).
- Migration concurrency safety via advisory lock.
- Backup cost: daily incrementals + 16 MB WAL segments instead of daily ~600 MB full dumps; gzip compression; chunk split verified; total storage separately reported. No throughput benchmark was measured.

## 10. Remaining risks and blockers

1. **pgBackRest unavailable on Windows** — native PostgreSQL 18 toolchain used instead (same capabilities).
2. **Live cluster restart required** — `archive_mode=on`, `archive_command`, `summarize_wal=on`, `max_wal_senders=4`, `wal_level=replica` need `enable-wal-archiving.ps1` (or manual `ALTER SYSTEM`) and a controlled PostgreSQL restart. Without it, backups against port 5433 fail with a clear preflight error.
3. **External disk and task not configured/tested in production** — default repo `E:/KarnaBackups/karna-pg`; scheduled task registration is provided but not run; the first production full backup, deep verify, restore test and removal of old dumps must be done by the operator after approval. Existing backups must stay until that verification passes.
4. **No live restore test executed** — all restore/PITR/migration tests ran on isolated temporary clusters. Run `restore --record-test` against the production repository on an isolated directory before relying on it.
5. **`backend/.env` remains in git history** — untracked going forward, but existing secrets (DB URL/password, encryption key, admin hash, broker credentials) should be rotated if the repository was shared; consider history rewrite separately.
6. **UI manual backup** still writes a single `pg_dump -Fc` that can exceed 90 MB; use the new automated repository for the daily compliant backup.
7. Archived `.backup`/history files and WAL since the oldest retained backup are intentionally kept for PITR; this grows with write volume (monitored by `total_storage_bytes` and disk-free check). No offsite copy is configured.
8. `pg_combinebackup`/`pg_basebackup` are slow on this host (~10–20 s per operation, likely filesystem scanning); acceptable for daily jobs but test timings are slow.
9. `restore_command` embeds the absolute Node executable path at restore time; if Node moves, update `postgresql.auto.conf` in the restored copy.

## 11. Exact commands

```powershell
# 1) One-time live enablement (review; requires restart of the live cluster):
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\backup\enable-wal-archiving.ps1 -Repo E:\KarnaBackups\karna-pg -Port 5433 -User postgres -Database karna_rebuild
pg_ctl restart -D .pgdata -m fast
psql -h 127.0.0.1 -p 5433 -U postgres -d karna_rebuild -c "SELECT name, setting FROM pg_settings WHERE name IN ('wal_level','archive_mode','archive_command','summarize_wal');"

# 2) First full backup and verification (after the restart):
node scripts/backup/karna-backup.mjs backup --repo E:/KarnaBackups/karna-pg --type full
node scripts/backup/karna-backup.mjs verify --repo E:/KarnaBackups/karna-pg --deep
node scripts/backup/karna-backup.mjs monitor --repo E:/KarnaBackups/karna-pg

# 3) Daily backup wrapper (then register the scheduled task manually):
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\backup-db.ps1 -Repo E:\KarnaBackups\karna-pg -Retries 3 -VerifyDeep
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\backup\register-scheduled-task.ps1 -Repo E:\KarnaBackups\karna-pg

# 4) Monitor / status / list:
node scripts/backup/karna-backup.mjs monitor --repo E:/KarnaBackups/karna-pg
node scripts/backup/karna-backup.mjs status --repo E:/KarnaBackups/karna-pg
node scripts/backup/karna-backup.mjs list --repo E:/KarnaBackups/karna-pg

# 5) Restore / PITR / migration (new empty target directory; never overwrites production):
node scripts/backup/karna-backup.mjs restore --repo E:/KarnaBackups/karna-pg --target-dir D:/restore/karna --port 5434 --record-test
node scripts/backup/karna-backup.mjs restore --repo E:/KarnaBackups/karna-pg --backup latest --target-time "2026-12-30 07:00:00+00" --target-dir D:/restore/karna-pitr --port 5434 --record-test

# 6) Automated tests (isolated cluster, never touches port 5433):
node --test --test-concurrency=1 scripts/backup/tests/backup.test.mjs
```
