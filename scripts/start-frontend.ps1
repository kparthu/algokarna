# Serve the K.A.R.N.A. command shell with Vite.
$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$runtime = Get-Content -Raw -LiteralPath (Join-Path $root "scripts\runtime.json") | ConvertFrom-Json
Set-Location (Join-Path $root "frontend")

if (-not (Test-Path "node_modules")) {
    Write-Host "Installing frontend dependencies..."
    npm install
}

Write-Host "K.A.R.N.A. shell on http://$($runtime.frontend.host):$($runtime.frontend.port)"
npm run dev
