@echo off
title Xbox Profile Dashboard
cd /d "%~dp0"

:: "start.bat dev" is for editing the code: it restarts and rebuilds as files change.
:: Watching the files keeps part of a processor core busy, so a plain start leaves it out.
setlocal
set "RELOAD="
if /i "%~1"=="dev" (
    set XBOX_DEV=1
    set "RELOAD=--reload"
)

echo.
echo   Xbox Profile Dashboard
echo   ----------------------
echo   Starting server on http://localhost:8000
echo   Press Ctrl+C to stop
echo.

:: The app's own Python packages, apart from your other tools. Kept outside this
:: folder: OneDrive would sync thousands of package files.
set "VENV=%LOCALAPPDATA%\xbox-dashboard\venv"
set "PY=%VENV%\Scripts\python.exe"
if not exist "%PY%" (
    echo   First start: creating the Python environment...
    python -m venv "%VENV%" || goto :failed
)
:: Install only when requirements.txt changed since the last successful install.
fc /b requirements.txt "%VENV%\requirements.installed" >nul 2>&1
if errorlevel 1 (
    echo   Installing packages...
    "%PY%" -m pip install -q --disable-pip-version-check -r requirements.txt || goto :failed
    copy /y requirements.txt "%VENV%\requirements.installed" >nul
)

:: Open the browser once the server answers (a fixed delay was too short on a cold
:: start). Loading the page here also takes the slow first render off the browser.
start "" /min cmd /c "curl -s -o nul --retry 60 --retry-connrefused --retry-delay 1 http://127.0.0.1:8000/ & start http://localhost:8000"

:: Run uvicorn (stays in foreground — terminal shows logs)
"%PY%" -m uvicorn main:app %RELOAD% --port 8000
goto :eof

:failed
echo.
echo   Setup failed - see the message above.
pause
