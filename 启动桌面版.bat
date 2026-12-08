@echo off
REM ===========================================================
REM  LawSearch Desktop Launcher
REM ===========================================================
REM
REM  NOTE: This environment (DSH) injects ELECTRON_RUN_AS_NODE=1,
REM  which makes electron.exe run as plain Node and crash with:
REM    TypeError: Cannot read properties of undefined (reading 'handle')
REM  So we MUST remove that variable before launching electron.
REM ===========================================================

setlocal
cd /d "%~dp0"

REM Remove the variable that would degrade Electron to Node
set "ELECTRON_RUN_AS_NODE="

REM Check Electron is installed
if not exist "node_modules\electron\dist\electron.exe" (
  echo [ERROR] Electron not found in node_modules\electron\dist
  echo         Please run:  npm install --save-dev electron
  pause
  exit /b 1
)

echo Starting LawSearch...
start "" "node_modules\electron\dist\electron.exe" .

endlocal
