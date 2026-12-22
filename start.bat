@echo off
title Xbox Profile Dashboard
cd /d "%~dp0"

echo.
echo   Xbox Profile Dashboard
echo   ----------------------
echo   Starting server on http://localhost:8000
echo   Press Ctrl+C to stop
echo.

:: Open the browser once the server answers (a fixed delay was too short on a cold
:: start). Loading the page here also takes the slow first render off the browser.
start "" /min cmd /c "curl -s -o nul --retry 60 --retry-connrefused --retry-delay 1 http://127.0.0.1:8000/ & start http://localhost:8000"

:: Run uvicorn (stays in foreground — terminal shows logs)
set XBOX_DEV=1
python -m uvicorn main:app --reload --port 8000
