$ErrorActionPreference = 'Continue'
$root = 'D:\PERN\AlgoKarna'
$pgData = Join-Path $root '.pgdata'
$svcData = 'D:\Database\PSQL\data'
$log = Join-Path $root 'backend\logs\tray\admin-pg-inventory.log'
$lines = [System.Collections.Generic.List[string]]::new()
$lines.Add("checked_at=$([DateTime]::Now.ToString('o'))")
$lines.Add("app_data_dir=$pgData")
$lines.Add("service_data_dir=$svcData")
$pidPath = Join-Path $pgData 'postmaster.pid'
if (Test-Path -LiteralPath $pidPath) {
  $pidText = Get-Content -LiteralPath $pidPath
  $lines.Add("app_pid_file=$($pidText -join '|')")
  $targetPid = 0
  if ([int]::TryParse($pidText[0], [ref]$targetPid)) {
    try { $p = Get-Process -Id $targetPid -ErrorAction Stop; $lines.Add("pid_process=$($p.Id)|$($p.ProcessName)|$($p.Path)") }
    catch { $lines.Add("pid_process=absent") }
  }
}
try {
  $allPg = Get-CimInstance Win32_Process -Filter "Name='postgres.exe'"
  foreach ($p in $allPg) { $lines.Add("postgres_process=$($p.ProcessId)|$($p.ExecutablePath)|$($p.CommandLine)") }
  if (-not $allPg) { $lines.Add('postgres_processes=none') }
} catch { $lines.Add("process_inventory_error=$($_.Exception.GetType().Name)") }
foreach ($port in 5432,5433,5434,8000,5170) {
  try {
    $listeners = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue
    foreach ($l in $listeners) { $lines.Add("listener=$port|$($l.LocalAddress)|$($l.OwningProcess)") }
    if (-not $listeners) { $lines.Add("listener=$port|none") }
  } catch { $lines.Add("listener=$port|error:$($_.Exception.GetType().Name)") }
}
try {
  $svc = Get-CimInstance Win32_Service -Filter "Name='postgresql-x64-18'"
  if ($svc) { $lines.Add("service=$($svc.Name)|$($svc.State)|$($svc.StartMode)|$($svc.PathName)") } else { $lines.Add('service=not_registered') }
} catch { $lines.Add("service_query_error=$($_.Exception.GetType().Name)") }
foreach ($path in $pgData,$svcData) {
  $status = & 'C:\Program Files\PostgreSQL\18\bin\pg_ctl.exe' status -D $path 2>&1
  $lines.Add("pg_ctl_status=$path|$($status -join ' ')")
}
$lines | Set-Content -LiteralPath $log -Encoding utf8
