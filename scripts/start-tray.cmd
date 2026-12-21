@echo off
setlocal
set "KARNA_PYTHONW=%~dp0..\backend\.venv\Scripts\pythonw.exe"
set "KARNA_TRAY=%~dp0tray_controller.pyw"
if not exist "%KARNA_PYTHONW%" (
  echo K.A.R.N.A. backend virtual environment is missing: "%KARNA_PYTHONW%"
  exit /b 1
)
if not exist "%KARNA_TRAY%" (
  echo K.A.R.N.A. Python tray controller is missing: "%KARNA_TRAY%"
  exit /b 1
)
start "" "%KARNA_PYTHONW%" "%KARNA_TRAY%"
exit /b 0
