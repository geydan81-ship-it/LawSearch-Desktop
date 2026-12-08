@echo off
chcp 65001 >nul
title LawSearch macOS Style
cd /d "%~dp0"

set "APP=%~dp0"
set "DATA=%~dp0"
set "PORT=8899"

set "NODE="
if exist "C:\Program Files\nodejs\node.exe" set "NODE=C:\Program Files\nodejs\node.exe"
if not defined NODE (
  for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE set "NODE=%%i"
)
if not defined NODE (
  echo [ERROR] Node.js not found. Please install Node.js first.
  pause
  exit /b 1
)

echo.
echo   ========================================
echo      LawSearch - macOS Style
echo   ========================================
echo.

REM ---- 1. check if port already in use ----
netstat -ano | findstr ":%PORT% " | findstr "LISTENING" >nul 2>&1
if not errorlevel 1 (
  echo   [OK] Service already running on port %PORT%
  start "" "http://127.0.0.1:%PORT%"
  timeout /t 2 >nul
  exit /b 0
)

REM ---- 2. start ollama if not running ----
netstat -ano | findstr ":11434 " | findstr "LISTENING" >nul 2>&1
if errorlevel 1 (
  echo   Starting Ollama...
  set "OLLAMA_MODELS=%DATA%\ollama-models"
  set "OLLAMA_IGPU_ENABLE=1"
  set "OLLAMA_VULKAN=1"
  start "" /min "%DATA%\ollama-portable\ollama.exe" serve
  echo   Waiting for Ollama...
  for /l %%i in (1,1,20) do (
    timeout /t 1 >nul
    netstat -ano | findstr ":11434 " | findstr "LISTENING" >nul 2>&1
    if not errorlevel 1 goto OLLAMA_READY
  )
  echo   [WARN] Ollama may not be ready, continuing anyway...
  :OLLAMA_READY
) else (
  echo   [OK] Ollama already running
)

REM ---- 3. start web server ----
echo   Starting LawSearch...
set "OLLAMA_MODELS=%DATA%\ollama-models"
set "WEB_PORT=%PORT%"
set "LAWB_ROOT=%APP%"
set "LAWB_DATA=%DATA%"
set "NODE_OPTIONS=--max-old-space-size=8192"

start "" /min cmd /c ""%NODE%" web.mjs > "%~dp0server.log" 2>&1"

echo   Waiting for service...
for /l %%i in (1,1,40) do (
  timeout /t 1 >nul
  netstat -ano | findstr ":%PORT% " | findstr "LISTENING" >nul 2>&1
  if not errorlevel 1 goto WEB_READY
)
echo   [ERROR] Service failed to start. Check server.log
pause
exit /b 1

:WEB_READY
echo.
echo   Service ready: http://127.0.0.1:%PORT%
echo.
start "" "http://127.0.0.1:%PORT%"
timeout /t 3 >nul
exit /b 0
