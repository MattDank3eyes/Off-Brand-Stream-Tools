@echo off
rem stream-alerts local mode (Windows): single user, no login, 127.0.0.1 only.
rem Installs dependencies on first run, starts the server and opens the dashboard in your browser.
rem   Double-click start-local.bat   (or: set PORT=3001 ^&^& start-local.bat)
setlocal
cd /d "%~dp0"
if "%PORT%"=="" set PORT=3000
set "URL=http://127.0.0.1:%PORT%/"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 20 or newer is required: https://nodejs.org/
  pause
  exit /b 1
)
for /f %%v in ('node -p "process.versions.node.split('.')[0]"') do set NODE_MAJOR=%%v
if %NODE_MAJOR% LSS 20 (
  echo Node.js 20 or newer is required. Download it from https://nodejs.org/
  pause
  exit /b 1
)

if not exist "node_modules\better-sqlite3" goto install
if not exist "node_modules\ws" goto install
goto run
:install
echo Installing dependencies (first run)...
if exist package-lock.json (call npm ci --omit=dev --no-audit --no-fund --loglevel=error) else (call npm install --omit=dev --no-audit --no-fund --loglevel=error)
if errorlevel 1 (
  echo npm install failed.
  pause
  exit /b 1
)

:run
rem open the browser once /health answers (background helper), then run the server in this window
start "" /b node -e "const u=process.env.URL;let n=0;const t=()=>require('http').get(u+'health',r=>{if(r.statusCode===200)require('child_process').exec('start \"\" \"'+u+'\"');else if(++n<50)setTimeout(t,200)}).on('error',()=>{if(++n<50)setTimeout(t,200)});t()"
node server.js --local
if errorlevel 1 pause
endlocal
