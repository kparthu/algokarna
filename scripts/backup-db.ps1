# Daily K.A.R.N.A. database backup with one-day retention.
# Run: powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\backup-db.ps1

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$backupDir = Join-Path $root ".database-backups"
New-Item -ItemType Directory -Force -Path $backupDir | Out-Null

$envFile = Join-Path $root "backend\.env"
if (-not (Test-Path $envFile)) { throw "backend\.env not found" }
$line = (Get-Content $envFile | Where-Object { $_ -match '^\s*KARNA_DATABASE_URL\s*=' } | Select-Object -First 1)
if (-not $line) { throw "KARNA_DATABASE_URL not found in backend\.env" }
$urlText = ($line -split '=', 2)[1].Trim().Trim('"').Trim("'")
$uri = [System.Uri]$urlText
$userInfo = $uri.UserInfo.Split(':', 2)
$dbUser = $userInfo[0]
$dbPassword = if ($userInfo.Count -gt 1) { $userInfo[1] } else { "" }
$dbHost = $uri.Host
$dbPort = if ($uri.Port -gt 0) { $uri.Port } else { 5432 }
$dbName = $uri.AbsolutePath.TrimStart('/')

$pgDump = "C:\Program Files\PostgreSQL\18\bin\pg_dump.exe"
if (-not (Test-Path $pgDump)) { throw "pg_dump.exe not found at $pgDump" }

$timestamp = Get-Date -Format "yyyyMMdd-HHmmss"
$backupFile = Join-Path $backupDir "karna-$timestamp.dump"

$env:PGPASSWORD = $dbPassword
& $pgDump -h $dbHost -p $dbPort -U $dbUser -Fc -f $backupFile $dbName
if ($LASTEXITCODE -ne 0) { throw "pg_dump failed with exit code $LASTEXITCODE" }

# Keep only the newest backup file.
Get-ChildItem -Path $backupDir -Filter "karna-*.dump" -File |
    Sort-Object LastWriteTime -Descending |
    Select-Object -Skip 1 |
    Remove-Item -Force

Write-Host "Backup created: $backupFile"