@echo off
REM VaultZone — double-clickable launcher for Windows.
cd /d "%~dp0"
echo.
echo   === VAULTZONE v7.12 ===
echo.
where node >nul 2>nul
if errorlevel 1 (
  echo   Node.js is not installed.
  echo   Download the LTS installer from https://nodejs.org/ , run it,
  echo   then double-click this file again.
  echo.
  pause
  exit /b 1
)
if not exist node_modules ( echo   Installing one-time... & call npm install --silent )
echo   Starting... browser will open at http://localhost:3000
echo   Leave this window OPEN while playing. Close it to stop.
echo.
start "" http://localhost:3000
node server/index.js
