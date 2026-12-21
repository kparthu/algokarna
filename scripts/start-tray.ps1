# Backward-compatible launcher. The tray UI and service management now run in
# the Pythonw controller; this script contains no PowerShell service logic.
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$pythonw = Join-Path $root 'backend\.venv\Scripts\pythonw.exe'
$controller = Join-Path $PSScriptRoot 'tray_controller.pyw'

if (-not (Test-Path -LiteralPath $pythonw -PathType Leaf)) {
    throw "Backend Pythonw is missing: $pythonw. Create the backend virtual environment before starting the tray."
}
if (-not (Test-Path -LiteralPath $controller -PathType Leaf)) {
    throw "Python tray controller is missing: $controller"
}

Start-Process -FilePath $pythonw -ArgumentList ('"{0}"' -f $controller) -WorkingDirectory $root -WindowStyle Hidden
