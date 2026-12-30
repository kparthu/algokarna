# Daily K.A.R.N.A. database backup (PostgreSQL 18 native full/incremental + WAL).
# Wraps scripts/backup/karna-backup.mjs. Existing .database-backups dumps are
# left untouched; retention is managed inside the backup repository.
# Run: powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\backup-db.ps1
param(
    [string]$Repo = $env:KARNA_BACKUP_REPO,
    [int]$Retries = 3,
    [switch]$VerifyDeep,
    [switch]$SkipMonitor
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($Repo)) { $Repo = "E:\KarnaBackups\karna-pg" }
$cli = Join-Path $root "scripts\backup\karna-backup.mjs"
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw "Node.js 20+ is required for the K.A.R.N.A. backup CLI." }

New-Item -ItemType Directory -Force -Path $Repo | Out-Null
$logDir = Join-Path $Repo "logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$logFile = Join-Path $logDir ("daily-{0}.log" -f (Get-Date -Format "yyyyMMdd"))

function Invoke-BackupStep([string]$Label, [string[]]$Arguments) {
    Write-Host "[backup-db] $Label"
    & $node $cli @Arguments 2>&1 | ForEach-Object {
        $line = [string]$_
        Write-Host $line
        Add-Content -LiteralPath $logFile -Value $line
    }
    return $LASTEXITCODE
}

$code = Invoke-BackupStep "backup (auto full/incremental)" @("backup", "--repo", $Repo, "--type", "auto", "--retries", "$Retries")
if ($code -ne 0) { throw "Backup failed with exit code $code. See $logFile" }

$verifyArgs = @("verify", "--repo", $Repo)
if ($VerifyDeep) { $verifyArgs += "--deep" }
$code = Invoke-BackupStep "verify repository" $verifyArgs
if ($code -ne 0) { throw "Backup verification failed with exit code $code. See $logFile" }

if (-not $SkipMonitor) {
    $code = Invoke-BackupStep "monitor" @("monitor", "--repo", $Repo)
    if ($code -ne 0) { throw "Backup monitor reported issues (exit code $code). See $logFile" }
}

Write-Host "[backup-db] completed successfully. Log: $logFile"
