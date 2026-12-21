# K.A.R.N.A. one-click development launch (DB + API + shell).
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$runtime = Get-Content -Raw -LiteralPath (Join-Path $root "scripts\runtime.json") | ConvertFrom-Json

# K.A.R.N.A. uses the PostgreSQL server configured in backend/.env.
# start-backend starts the project-local 5433 cluster when it is not already running.

Start-Process powershell -ArgumentList "-NoExit", "-ExecutionPolicy", "Bypass", "-File", "$PSScriptRoot\start-backend.ps1"
Start-Sleep -Seconds 3
Start-Process powershell -ArgumentList "-NoExit", "-ExecutionPolicy", "Bypass", "-File", "$PSScriptRoot\start-frontend.ps1"
Start-Sleep -Seconds 4
Start-Process ("http://{0}:{1}" -f $runtime.frontend.host, $runtime.frontend.port)

Write-Host "K.A.R.N.A. is launching. Close the two PowerShell windows to stop it."
