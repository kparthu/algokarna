# Enables PostgreSQL 18 WAL archiving and incremental-backup support for K.A.R.N.A.
# NOT run automatically against the live cluster. Creates/updates an isolated
# cluster when -DataDir is given, or targets the connection from backend/.env.
# archive_mode and summarize_wal need a PostgreSQL restart to take effect.
param(
    [string]$Repo = $env:KARNA_BACKUP_REPO,
    [string]$HostName = "127.0.0.1",
    [int]$Port = 5433,
    [string]$User = "postgres",
    [string]$Database = "karna_rebuild",
    [string]$PgBin = "C:\Program Files\PostgreSQL\18\bin"
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
if ([string]::IsNullOrWhiteSpace($Repo)) { $Repo = "E:\KarnaBackups\karna-pg" }
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw "Node.js 20+ is required for WAL archiving (archive_command runs the backup CLI)." }
$nodePath = $node.Replace("\", "/")
$cli = (Join-Path $root "scripts\backup\karna-backup.mjs").Replace("\", "/")
$repo = $Repo.Replace("\", "/")
$archiveCommand = "`"$nodePath`" `"$cli`" wal-push --repo `"$repo`" --wal-path `"%p`" --wal-file `"%f`""
$psql = Join-Path $PgBin "psql.exe"
if (-not (Test-Path -LiteralPath $psql)) { throw "psql.exe not found at $psql" }

# Archive WAL one segment every time a segment fills or is switched; keep
# incremental summaries enabled for pg_basebackup --incremental.
$sql = @"
ALTER SYSTEM SET wal_level = 'replica';
ALTER SYSTEM SET archive_mode = 'on';
ALTER SYSTEM SET archive_command = '$($archiveCommand.Replace("'", "''"))';
ALTER SYSTEM SET summarize_wal = 'on';
ALTER SYSTEM SET max_wal_senders = 4;
ALTER SYSTEM SET archive_timeout = '5min';
SELECT pg_reload_conf();
"@
$sql | & $psql -h $HostName -p $Port -U $User -d $Database -v ON_ERROR_STOP=1
if ($LASTEXITCODE -ne 0) { throw "Could not apply ALTER SYSTEM settings." }
Write-Host "WAL archiving settings queued. RESTART PostgreSQL now so archive_mode and summarize_wal take effect:"
Write-Host "  pg_ctl restart -D <data-directory> -m fast"
Write-Host "Then verify: SELECT name, setting FROM pg_settings WHERE name IN ('wal_level','archive_mode','archive_command','summarize_wal');"
