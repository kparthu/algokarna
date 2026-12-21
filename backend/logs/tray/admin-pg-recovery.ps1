$ErrorActionPreference = 'Stop'
$root = 'D:\PERN\AlgoKarna'
$pgData = Join-Path $root '.pgdata'
$pgCtl = 'C:\Program Files\PostgreSQL\18\bin\pg_ctl.exe'
$pgReady = 'C:\Program Files\PostgreSQL\18\bin\pg_isready.exe'
$python = Join-Path $root 'backend\.venv\Scripts\python.exe'
$logDir = Join-Path $root 'backend\logs\tray'
$logPath = Join-Path $logDir 'admin-pg-recovery.log'
function Log([string]$Message) { Add-Content -LiteralPath $logPath -Value "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') | $Message" }
try {
    Log 'Starting approved project PostgreSQL recovery.'
    $pidFile = Join-Path $pgData 'postmaster.pid'
    if (!(Test-Path -LiteralPath $pidFile)) { throw 'Project postmaster.pid is missing; refusing to start or stop any database.' }
    $pidValue = [int](Get-Content -LiteralPath $pidFile | Select-Object -First 1)
    $postmaster = Get-CimInstance Win32_Process -Filter "ProcessId=$pidValue"
    if (!$postmaster -or $postmaster.Name -ne 'postgres.exe' -or $postmaster.CommandLine -notmatch '\.pgdata') {
        throw "PID $pidValue is not verified as the project PostgreSQL process; no changes made."
    }
    $listener = Get-NetTCPConnection -State Listen -LocalPort 5433 -ErrorAction SilentlyContinue | Where-Object OwningProcess -eq $pidValue
    if (!$listener) { throw "Project PID $pidValue does not own port 5433; no changes made." }
    Log "Verified project PostgreSQL PID $pidValue owns 127.0.0.1:5433."
    $stopOutput = & $pgCtl stop -D $pgData -m fast -w -t 30 2>&1
    $stopCode = $LASTEXITCODE
    foreach ($line in $stopOutput) { Log "pg_ctl stop: $line" }
    if ($stopCode -ne 0) { throw "pg_ctl fast stop failed with exit code $stopCode; no forced termination attempted." }
    $deadline = (Get-Date).AddSeconds(30)
    do { Start-Sleep -Milliseconds 500; $listener = Get-NetTCPConnection -State Listen -LocalPort 5433 -ErrorAction SilentlyContinue } while ($listener -and (Get-Date) -lt $deadline)
    if ($listener) { throw 'Port 5433 remained open after the clean shutdown; refusing another start.' }
    Log 'Clean shutdown confirmed; starting the same cluster on 5433.'
    $pgLog = Join-Path $root ('backend\logs\postgres-5433.admin-recovery.' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.log')
    $startOutput = & $pgCtl start -D $pgData -l $pgLog -o '-p 5433 -c listen_addresses=127.0.0.1' -w 2>&1
    $startCode = $LASTEXITCODE
    foreach ($line in $startOutput) { Log "pg_ctl start: $line" }
    if ($startCode -ne 0) { throw "pg_ctl start failed with exit code $startCode; see $pgLog." }
    $ready = $false
    for ($i = 0; $i -lt 30; $i++) { & $pgReady -h 127.0.0.1 -p 5433 *> $null; if ($LASTEXITCODE -eq 0) { $ready = $true; break }; Start-Sleep -Seconds 1 }
    if (!$ready) { throw "PostgreSQL did not pass pg_isready; see $pgLog." }
    Push-Location (Join-Path $root 'backend')
    try {
        $probe = @"
from sqlalchemy import create_engine, text
from app.config import settings
engine = create_engine(settings.database_url, connect_args={"connect_timeout": 5}, pool_pre_ping=True)
try:
    with engine.connect() as connection:
        assert connection.execute(text("SELECT 1")).scalar_one() == 1
        print("Configured application database SELECT 1: PASS")
finally:
    engine.dispose()
"@
        $probeOutput = $probe | & $python -
        $probeCode = $LASTEXITCODE
        foreach ($line in $probeOutput) { Log $line; Write-Output $line }
        if ($probeCode -ne 0) { throw 'The configured application database probe failed.' }
    } finally { Pop-Location }
    Log 'PostgreSQL clean recovery and configured DB probe passed.'
} catch {
    Log "RECOVERY FAILED: $($_.Exception.Message)"
    Write-Output "RECOVERY FAILED: $($_.Exception.Message)"
    exit 1
}

