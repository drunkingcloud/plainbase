@echo off
setlocal
cd /d "%~dp0"

if not exist "node_modules\electron" (
  echo [Plainbase] Missing dependencies, running npm install...
  call npm install
  if errorlevel 1 (
    echo.
    echo [Plainbase] npm install failed.
    pause
    exit /b 1
  )
)

echo [Plainbase] Starting desktop app...
call npm start
if errorlevel 1 (
  echo.
  echo [Plainbase] App exited with error code %errorlevel%.
  pause
  exit /b %errorlevel%
)
