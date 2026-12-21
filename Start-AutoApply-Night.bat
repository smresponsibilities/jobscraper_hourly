@echo off
rem Double-click launcher for Jobscraper-next + Cline Auto-Resume + Virtual Desktop #2 declutter.
rem Pass --sleep to switch straight to Virtual Desktop #2 for overnight unattended run.
rem Pass --with-workday to also supervise submit-100.cjs (requires STOP_AUTOAPPLY.flag absent).
cd /d "%~dp0"
set "PS_ARGS=-NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\one-click-overnight.ps1""
:parse
if "%~1"=="" goto run
if /I "%~1"=="--sleep" set "PS_ARGS=%PS_ARGS% -SleepMode"
if /I "%~1"=="--with-workday" set "PS_ARGS=%PS_ARGS% -WithWrapper"
shift
goto parse
:run
powershell.exe %PS_ARGS%
timeout /t 4 >nul
