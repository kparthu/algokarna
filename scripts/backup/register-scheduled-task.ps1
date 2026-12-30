# Registers the daily K.A.R.N.A. backup scheduled task. NOT run automatically.
# Run manually from an elevated PowerShell on the backup server:
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\backup\register-scheduled-task.ps1
param(
    [string]$TaskName = "Karna-PostgreSQL-Backup",
    [string]$Repo = "E:\KarnaBackups\karna-pg",
    [string]$At = "02:30",
    [string]$RunAs = $env:USERNAME,
    [switch]$Force
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$script = Join-Path $root "scripts\backup-db.ps1"
if (-not (Test-Path -LiteralPath $script)) { throw "Backup script not found: $script" }

$action = New-ScheduledTaskAction -Execute "powershell.exe" `
    -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$script`" -Repo `"$Repo`" -Retries 3 -VerifyDeep"
$trigger = New-ScheduledTaskTrigger -Daily -At $At
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Hours 6)
$principal = New-ScheduledTaskPrincipal -UserId $RunAs -LogonType S4U -RunLevel Highest

if ((Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) -and -not $Force) {
    throw "Scheduled task '$TaskName' already exists. Re-run with -Force to replace it."
}
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force:$Force | Out-Null
Write-Host "Registered scheduled task '$TaskName' daily at $At -> $Repo"
