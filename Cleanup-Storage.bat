@echo off
setlocal
cd /d "%~dp0"
echo === Safe Storage Cleanup and Optional Project Reinstall ===
echo Preserves queue.sqlite, qa-cache.sqlite, resumes, receipts, ledger, .env, browser cookies/logins, and .cline db/settings.
echo.
echo   [1] Dry-run preview (deletes nothing)
echo   [2] Safe clean (TEMP, browser caches, npm/pip/pnpm caches, stale out/ and autoapply tmp)
echo   [3] Deep clean (+ web\.next, .cache\selenium, .cline cache/logs)
echo   [4] Deep clean + reinstall node_modules in a project
echo   [5] Exit
echo.
set /p CHOICE="Choose 1-5: "
if "%CHOICE%"=="1" (
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\cleanup-storage.ps1"
) else if "%CHOICE%"=="2" (
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\cleanup-storage.ps1" -Apply
) else if "%CHOICE%"=="3" (
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\cleanup-storage.ps1" -Apply -Deep
) else if "%CHOICE%"=="4" (
    set "PROJ=D:\Jobscraper-next"
    set /p PROJ="Project folder (Enter for D:\Jobscraper-next): "
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\cleanup-storage.ps1" -Apply -Deep -ReinstallProject "%PROJ%"
) else (
    exit /b 0
)
echo.
pause
