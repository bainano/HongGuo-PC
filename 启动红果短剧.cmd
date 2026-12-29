@echo off
setlocal
title HongGuo TV

rem ------------------------------------------------------------
rem  ONLY job: open the HongGuo TV app window (dev-server version)
rem  The app window loads http://localhost:5173 (refresh to see changes).
rem  Closing the app window stops the frontend/backend started here.
rem
rem  WHY THERE IS NO "/min" HERE:
rem  A console created MINIMIZED or HIDDEN (start /min, start /b,
rem  -WindowStyle Hidden) is never handed over to Windows Terminal; the
rem  system silently falls back to the legacy conhost black box, and no
rem  registry/setting can override that rule. A normally-started console
rem  IS handed over, so just drop /min and the window shows up inside
rem  Windows Terminal.
rem ------------------------------------------------------------

set "ROOT=%~dp0"
set "APP_URL=http://localhost:5173"

rem IDE sometimes injects ELECTRON_RUN_AS_NODE, which makes electron run
rem main.js as plain Node without opening a window.
if defined ELECTRON_RUN_AS_NODE set "ELECTRON_RUN_AS_NODE="

call :stopbg

echo [1/3] start backend ...
cd /d "%ROOT%backend"
start "HG-Backend" cmd /c "node custom-server/index.mjs"

echo [2/3] start vite dev server ...
cd /d "%ROOT%desktop"
start "HG-Vite" cmd /c "node node_modules\vite\bin\vite.js --port 5173 --strictPort"

echo       waiting for frontend ...
powershell -NoProfile -Command "$end=(Get-Date).AddSeconds(60); while((Get-Date) -lt $end){ try{ $r=Invoke-WebRequest '%APP_URL%/' -UseBasicParsing -TimeoutSec 2; if($r.StatusCode -ge 200){ exit 0 } }catch{}; Start-Sleep -Milliseconds 400 }; exit 1"
if errorlevel 1 (
  echo.
  echo [ERROR] frontend not ready within 60s - check the HG-Vite window.
  call :stopbg
  pause
  exit /b 1
)

echo [3/3] open app window ...
cd /d "%ROOT%desktop"
set "VITE_DEV_SERVER_URL=%APP_URL%"
call node_modules\.bin\electron.cmd --no-sandbox .

call :stopbg
endlocal
exit /b 0

:stopbg
rem Stop by process identity and listening port.
rem taskkill by WINDOWTITLE is kept as a first pass, but it is no longer
rem relied upon: inside Windows Terminal the window title belongs to the
rem terminal, so the title filter alone can match nothing and leak servers.
taskkill /FI "WINDOWTITLE eq HG-Vite" /T /F >nul 2>nul
taskkill /FI "WINDOWTITLE eq HG-Backend" /T /F >nul 2>nul
powershell -NoProfile -Command "foreach($x in 5173,8788,8789,8790,8791,8792){ Get-NetTCPConnection -LocalPort $x -State Listen -ErrorAction SilentlyContinue | ForEach-Object { if($_.OwningProcess){ Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue } } }"
powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine -match 'HongGuo-PC' -and ( $_.CommandLine -match 'vite\.js' -or $_.CommandLine -match 'custom-server[\\/]index\.mjs' -or $_.Name -eq 'electron.exe' ) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
exit /b 0
