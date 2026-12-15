# scripts/stop-autoapply.ps1
# Deep kill-switch: sets BOTH STOP_AUTOAPPLY.flag sentinels, disables auto-respawning
# Task Scheduler jobs, terminates all JobScraper workers/supervisors/captcha agents/HITL popups
# and pipeline browser trees (never touches personal Chrome/Edge/Opera profiles), and clears locks.
param(
    [switch]$IncludeCline,
    [switch]$Silent
)

$ErrorActionPreference = 'Continue'
$repoRoot = Split-Path -Parent $PSScriptRoot
$stateDir = Join-Path $repoRoot 'state\autoapply'
$portalReview = Join-Path $stateDir 'portal-review'
if (-not (Test-Path -LiteralPath $portalReview)) {
    New-Item -ItemType Directory -Path $portalReview -Force | Out-Null
}

# 1. Write BOTH STOP_AUTOAPPLY.flag sentinels using absolute paths so cwd never matters.
$stamp = "STOP_REQUESTED_$(Get-Date -Format 'o')"
$portalFlag = Join-Path $portalReview 'STOP_AUTOAPPLY.flag'
$rootFlag = Join-Path $repoRoot 'STOP_AUTOAPPLY.flag'
foreach ($flag in @($portalFlag, $rootFlag)) {
    Set-Content -LiteralPath $flag -Value $stamp -Encoding UTF8 -Force
    if (-not $Silent) { Write-Host "[STOP] Sentinel flag set at: $flag" -ForegroundColor Red }
}

# 2. Disable Task Scheduler respawners so stopped workers/popups never re-launch every minute.
foreach ($taskName in @('jobscraper-watchdog', 'Jobscraper Autoapply')) {
    try {
        $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        if ($task) {
            Disable-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue | Out-Null
            if (-not $Silent) { Write-Host "[STOP] Disabled Scheduled Task: $taskName" -ForegroundColor Yellow }
        }
    } catch {}
}

# 3. Terminate every JobScraper worker, watchdog, supervisor, captcha agent, launcher, and pipeline browser tree.
$workerPattern = 'run-overnight-marathon|drain-backfill-and-hourly|immortal-supervisor|prove-100-jobs|drain-handholds|handhold-job|captcha-agent|captcha-solver-local|log-autoapply-progress|start-gate-runF|start-drain-pass2|out[/\\]watchdog\.ps1|cu-run-batch|cline_auto_continue\.py'
$browserPattern = 'playwright_chromiumdev_profile|--autoapply-owner=|AUTOAPPLY-HITL|D:\\Jobscraper-next\\state\\autoapply|D:/Jobscraper-next/state/autoapply|--window-position=-2400|D:\\autoapply-tmp'

$allProcs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
$targets = @()
foreach ($p in $allProcs) {
    $procId = [int]$p.ProcessId
    if ($procId -eq $PID) { continue }
    $cmd = [string]$p.CommandLine
    if (-not $cmd) { continue }
    # Never terminate this script's own parent invocation shell
    if ($cmd -match 'stop-autoapply\.ps1') { continue }

    $isWorker = ($cmd -match $workerPattern)
    $isAutoBrowser = ($p.Name -in @('chrome.exe', 'firefox.exe', 'camoufox.exe', 'chrome-headless-shell.exe', 'headless_shell.exe')) -and (
        ($cmd -match $browserPattern) -or ($p.Name -eq 'camoufox.exe')
    )
    $isClineProc = $IncludeCline -and ($p.Name -in @('cline-app.exe', 'cline-cli.exe') -or $cmd -match 'D:\\Cline\\|D:/Cline/|cline-hub-daemon|manual-cu-profile')

    if ($isWorker -or $isAutoBrowser -or $isClineProc) {
        $targets += $p
    }
}

foreach ($t in $targets) {
    $tid = [int]$t.ProcessId
    if (-not $Silent) { Write-Host "[STOP] Terminating $($t.Name) PID=$tid..." -ForegroundColor Yellow }
    try {
        taskkill /PID $tid /T /F 2>&1 | Out-Null
    } catch {}
    Stop-Process -Id $tid -Force -ErrorAction SilentlyContinue
}

# 4. Clean worker / supervisor / drain lock files.
$locks = @(
    (Join-Path $stateDir 'worker.lock'),
    (Join-Path $portalReview 'worker.lock'),
    (Join-Path $portalReview 'supervisor.lock'),
    (Join-Path $repoRoot 'out\drain.lock')
)
foreach ($lf in $locks) {
    if (Test-Path -LiteralPath $lf) {
        Remove-Item -LiteralPath $lf -Force -ErrorAction SilentlyContinue
    }
}

# 5. Verify nothing pipeline-owned survived.
Start-Sleep -Milliseconds 350
$survivors = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
    $cid = [int]$_.ProcessId
    $c = [string]$_.CommandLine
    $cid -ne $PID -and $c -and ($c -notmatch 'stop-autoapply\.ps1') -and (
        ($c -match $workerPattern) -or
        ($_.Name -in @('chrome.exe', 'firefox.exe', 'camoufox.exe') -and (($c -match $browserPattern) -or $_.Name -eq 'camoufox.exe'))
    )
})

if ($survivors.Count -gt 0) {
    Write-Warning "[STOP] $($survivors.Count) process(es) survived first pass; retrying taskkill..."
    foreach ($s in $survivors) {
        taskkill /PID ([int]$s.ProcessId) /T /F 2>&1 | Out-Null
    }
}

if (-not $Silent) {
    Write-Host "[STOP] Deep stop complete (flags written, Scheduled Tasks disabled, workers + popup Chrome trees stopped)." -ForegroundColor Green
}
