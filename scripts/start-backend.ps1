# Install, migrate and serve the clean-room K.A.R.N.A. API (Node.js + Express).
param([switch]$PrepareOnly)
$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
Set-Location (Join-Path $root "backend")
$runtime = Get-Content -Raw -LiteralPath (Join-Path $root "scripts\runtime.json") | ConvertFrom-Json
$apiHost = [string]$runtime.api.host
$apiPort = [int]$runtime.api.port

function Test-TcpPort([int]$Port, [string]$HostName = "127.0.0.1") {
    $client = [System.Net.Sockets.TcpClient]::new()
    try {
        $task = $client.ConnectAsync($HostName, $Port)
        return $task.Wait(700) -and $client.Connected
    } catch {
        return $false
    } finally {
        $client.Dispose()
    }
}

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw "Node.js 20+ is required for the K.A.R.N.A. backend." }

if (-not (Test-Path -LiteralPath (Join-Path $root "backend\node_modules\express"))) {
    Write-Host "Installing backend dependencies..."
    & npm install --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw "npm install failed." }
}

if (Test-TcpPort $apiPort $apiHost) {
    throw "Configured API port $apiPort already has a listener; refusing to start a duplicate K.A.R.N.A. backend."
}

# Start the canonical project-local PostgreSQL cluster only when its port is closed.
if (-not (Test-TcpPort 5433)) {
    $pgData = Join-Path $root ".pgdata"
    $pgCtl = "C:\Program Files\PostgreSQL\18\bin\pg_ctl.exe"
    if (-not (Test-Path $pgData) -or -not (Test-Path $pgCtl)) {
        throw "The canonical PostgreSQL cluster or pg_ctl is missing; database startup was not attempted."
    }
    $pgLogName = "postgres-5433.{0}.log" -f (Get-Date -Format "yyyyMMdd-HHmmss")
    $pgLog = Join-Path $root (Join-Path "backend\logs" $pgLogName)
    & $pgCtl start -D $pgData -l $pgLog -o "-p 5433 -c listen_addresses=127.0.0.1" -w
    if ($LASTEXITCODE -ne 0) {
        throw "PostgreSQL could not start on port 5433. See $pgLog."
    }
    $ready = $false
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        if (Test-TcpPort 5433) { $ready = $true; break }
        Start-Sleep -Seconds 1
    }
    if (-not $ready) { throw "PostgreSQL did not become reachable on port 5433." }
}

& $node src/scripts/check-db.js
if ($LASTEXITCODE -ne 0) { throw "The configured application database is not reachable." }

& $node src/scripts/migrate.js
if ($LASTEXITCODE -ne 0) { throw "Database migration failed; API startup is cancelled." }
& $node src/scripts/seed.js
if ($LASTEXITCODE -ne 0) { throw "Default seeding failed; API startup is cancelled." }

if ($PrepareOnly) {
    Write-Host "K.A.R.N.A. database and migrations are ready."
    exit 0
}

Write-Host "K.A.R.N.A. API on http://$apiHost`:$apiPort"
& $node src/server.js
