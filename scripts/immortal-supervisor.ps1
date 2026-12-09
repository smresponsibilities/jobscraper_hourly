# Keep one project worker alive. The worker owns locks and browser cleanup.
param([switch]$CheckOnly, [int]$Lanes = 1)
$env:TEMP = "D:\autoapply-tmp"
$env:TMP = "D:\autoapply-tmp"
$env:PLAYWRIGHT_BROWSERS_PATH = "D:\playwright-browsers"
New-Item -ItemType Directory -Force -Path $env:TEMP, $env:PLAYWRIGHT_BROWSERS_PATH | Out-Null
$env:ENABLE_SMARTRECRUITERS = "1"
$env:WORKDAY_BROWSER_ENGINE = "camoufox"
$env:CAMOUFOX_ATS = "workday,smartrecruiters"

$repoRoot = Split-Path -Parent $PSScriptRoot
$stateDir = Join-Path $repoRoot 'state/autoapply/portal-review'
$flagPath = Join-Path $stateDir 'STOP_AUTOAPPLY.flag'
$rootFlagPath = Join-Path $repoRoot 'STOP_AUTOAPPLY.flag'
$workerScript = Join-Path $repoRoot 'scripts/drain-backfill-and-hourly.ts'
$profilePath = Join-Path $stateDir 'candidate.json'
$supervisorLock = Join-Path $stateDir 'supervisor.lock'
$supervisorScript = Join-Path $PSScriptRoot 'immortal-supervisor.ps1'
$logDir = Join-Path $repoRoot 'out'
$logPath = Join-Path $logDir 'supervisor.log'

if (-not (Test-Path $logDir)) {
    New-Item -ItemType Directory -Path $logDir -Force | Out-Null
}

function Log-Supervisor($msg) {
    $ts = [DateTimeOffset]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
    $line = "[$ts] $msg"
    Write-Host $line
    try {
        Add-Content -Path $logPath -Value $line -ErrorAction SilentlyContinue
    } catch {}
}

$script:lastProgressMonitorCheck = [DateTimeOffset]::MinValue
function Ensure-ProgressMonitor {
    if (([DateTimeOffset]::UtcNow - $script:lastProgressMonitorCheck).TotalSeconds -lt 60) { return }
    $script:lastProgressMonitorCheck = [DateTimeOffset]::UtcNow
    try {
        $monitorLock = Join-Path $stateDir 'progress-monitor.lock'
        if (Test-Path -LiteralPath $monitorLock) {
            $monitorPid = (Get-Content -LiteralPath $monitorLock -Raw).Trim()
            if ($monitorPid -match '^\d+$') {
                $monitor = Get-CimInstance Win32_Process -Filter "ProcessId = $([int]$monitorPid)" -ErrorAction SilentlyContinue
                if ($monitor -and $monitor.CommandLine -match 'log-autoapply-progress\.ps1') { return }
            }
        }
        $progressScript = Join-Path $PSScriptRoot 'log-autoapply-progress.ps1'
        $progress = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-WindowStyle', 'Hidden', '-File', "`"$progressScript`"") -WorkingDirectory $repoRoot -WindowStyle Hidden -PassThru
        Log-Supervisor "Started 30-minute progress monitor PID $($progress.Id)"
    } catch { Log-Supervisor "Progress monitor launch failed: $($_.Exception.Message)" }
}

if (-not ([System.Management.Automation.PSTypeName]'Win32SupPower').Type) {
    $csharpPowerCode = @'
using System;
using System.Runtime.InteropServices;
public static class Win32SupPower {
    [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    public static extern uint SetThreadExecutionState(uint esFlags);
}
'@
    Add-Type -TypeDefinition $csharpPowerCode -ErrorAction SilentlyContinue
}

$script:lastCaptchaCheck = [DateTimeOffset]::MinValue
function Ensure-CaptchaSidecar {
    if ($env:DISABLE_CAPTCHA_SIDECAR -eq '1') { return }
    if (([DateTimeOffset]::UtcNow - $script:lastCaptchaCheck).TotalSeconds -lt 30) { return }
    $script:lastCaptchaCheck = [DateTimeOffset]::UtcNow
    $isHealthy = $false
    try {
        $resp = Invoke-WebRequest -Uri 'http://127.0.0.1:8088/health' -TimeoutSec 3 -UseBasicParsing -ErrorAction Stop
        if ($resp.StatusCode -eq 200) { $isHealthy = $true }
    } catch {
        try {
            $resp2 = Invoke-WebRequest -Uri 'http://127.0.0.1:5000/health' -TimeoutSec 2 -UseBasicParsing -ErrorAction Stop
            if ($resp2.StatusCode -eq 200) { $isHealthy = $true }
        } catch {}
    }

    if (-not $isHealthy) {
        Log-Supervisor "CAPTCHA sidecar health check (http://127.0.0.1:8088/health) failed; restarting sidecar..."
        try {
            Get-CimInstance Win32_Process -Filter "Name = 'python.exe'" -ErrorAction SilentlyContinue | Where-Object {
                $_.CommandLine -match 'captcha-solver-local\.py'
            } | ForEach-Object {
                try { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
            }
            $startCaptchaScript = Join-Path $PSScriptRoot 'start-captcha-solver.ps1'
            if (Test-Path -LiteralPath $startCaptchaScript) {
                Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', "`"$startCaptchaScript`"", '-Port', '8088') -WorkingDirectory $repoRoot -WindowStyle Hidden | Out-Null
                Log-Supervisor "Dispatched start-captcha-solver.ps1 on port 8088"
            }
        } catch {
            Log-Supervisor "Failed to restart CAPTCHA sidecar: $($_.Exception.Message)"
        }
    }
}

function Test-SleepModeEnabled {
    $sleepJson = Join-Path $repoRoot 'state/autoapply/sleep-mode.json'
    if (Test-Path -LiteralPath $sleepJson) {
        try {
            $sm = Get-Content -LiteralPath $sleepJson -Raw | ConvertFrom-Json
            return [bool]$sm.enabled
        } catch {}
    }
    return $false
}

function Get-SystemFreeRamGb {
    try {
        $os = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
        return [Math]::Round(($os.FreePhysicalMemory / 1048576), 2)
    } catch {
        return $null
    }
}

function Stop-OrphanedAutomationBrowsers {
    try {
        $all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
        if (-not $all.Count) { return }
        $liveIds = @{}
        foreach ($p in $all) { $liveIds[[int]$p.ProcessId] = $true }

        # T5: owner-token registry (token -> owning worker pid, latest launch wins).
        # A token whose worker is still alive protects the whole browser tree;
        # a token whose worker is dead marks a positively owned orphan.
        $liveTokens = @{}
        $registryPath = Join-Path $repoRoot 'state/autoapply/browser-owner-registry.jsonl'
        if (Test-Path -LiteralPath $registryPath) {
            foreach ($line in @(Get-Content -LiteralPath $registryPath -ErrorAction SilentlyContinue)) {
                if (-not $line) { continue }
                try {
                    $rec = $line | ConvertFrom-Json
                    if ($rec.token -and $rec.workerPid) { $liveTokens[[string]$rec.token] = [int]$rec.workerPid }
                } catch {}
            }
        }
        $reaped = 0
        $protected = 0
        foreach ($p in $all) {
            if ($p.Name -notin @('chrome.exe', 'firefox.exe', 'camoufox.exe')) { continue }
            $ppid = [int]$p.ParentProcessId
            if ($liveIds.ContainsKey($ppid)) { continue }
            $cmd = [string]$p.CommandLine
            if ($p.Name -eq 'chrome.exe' -and ($cmd -match 'Profile\s+\d+|--profile-directory="Default"')) { continue }
            $tokenMatch = [regex]::Match($cmd, '--autoapply-owner=([0-9a-fA-F-]{8,})')
            # Only an explicitly registered owner with a dead worker and dead
            # parent is sufficient evidence. An unknown token or a generic
            # automation/browser path is not proof of this project's ownership.
            if (-not $tokenMatch.Success) { continue }
            $token = $tokenMatch.Groups[1].Value
            if (-not $liveTokens.ContainsKey($token)) { continue }
            $ownerPid = [int]$liveTokens[$token]
            if ($ownerPid -le 0 -or $liveIds.ContainsKey($ownerPid)) {
                $protected++
                continue
            }
            # Recheck PID, parent and command line immediately before action.
            $current = Get-CimInstance Win32_Process -Filter "ProcessId = $([int]$p.ProcessId)" -ErrorAction SilentlyContinue
            if (-not $current -or $current.Name -ne $p.Name -or
                $current.CommandLine -ne $p.CommandLine -or
                $current.ParentProcessId -ne $p.ParentProcessId -or
                $current.CreationDate -ne $p.CreationDate) { continue }
            if ((Get-CimInstance Win32_Process -Filter "ProcessId = $ownerPid" -ErrorAction SilentlyContinue) -or
                (Get-CimInstance Win32_Process -Filter "ProcessId = $ppid" -ErrorAction SilentlyContinue)) { continue }
            try {
                Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop
                # Count the exit only after verification, keep diagnostics otherwise.
                Start-Sleep -Milliseconds 150
                if (-not (Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue)) {
                    $reaped++
                } else {
                    Log-Supervisor ("[RAM-GUARD] Reap target survived termination: pid {0}" -f $p.ProcessId)
                }
            } catch {
                Log-Supervisor ("[RAM-GUARD] Reap failed for pid {0}: {1}" -f $p.ProcessId, $_.Exception.Message)
            }
        }
        if ($reaped -gt 0) { Log-Supervisor "[RAM-GUARD] Reaped $reaped owned orphaned automation browser process(es) (dead parent + dead owner token)." }
        if ($protected -gt 0) { Log-Supervisor "[RAM-GUARD] Protected $protected process(es) whose owner worker is still alive." }
    } catch {}
}

function Set-EmergencyLaneClamp {
    Log-Supervisor "[EMERGENCY] Free RAM < 0.8 GB. Clamping to 1 lane."
    Stop-OrphanedAutomationBrowsers
    $clamp = @{ reason = "Emergency Free RAM < 0.8 GB floor clamp"; lanes = 1; updatedAt = [DateTimeOffset]::UtcNow.ToString("o") } | ConvertTo-Json
    foreach ($p in @((Join-Path $stateDir 'lanes.json'), (Join-Path $repoRoot 'state/autoapply/lanes.json'))) {
        try { Set-Content -LiteralPath $p -Value $clamp -ErrorAction SilentlyContinue } catch {}
    }
}

$script:lastSleepState = $null
$script:lowRam = $false
function Sync-SleepModeAndExecutionState {
    $isSleep = Test-SleepModeEnabled
    if ($isSleep) {
        try { [Win32SupPower]::SetThreadExecutionState(0x80000001) | Out-Null } catch {}
    } else {
        try { [Win32SupPower]::SetThreadExecutionState(0x80000000) | Out-Null } catch {}
    }

    if ($script:lastSleepState -eq $true -and -not $isSleep) {
        Log-Supervisor "Sleep mode deactivated (wake); clamping back to 1 lane at next job boundary"
        $clamp = @{ reason = "Wake from sleep mode: clamp to 1 lane"; lanes = 1; updatedAt = [DateTimeOffset]::UtcNow.ToString("o") } | ConvertTo-Json
        foreach ($p in @((Join-Path $stateDir 'lanes.json'), (Join-Path $repoRoot 'state/autoapply/lanes.json'))) {
            try { Set-Content -LiteralPath $p -Value $clamp -ErrorAction SilentlyContinue } catch {}
        }
    }
    $script:lastSleepState = $isSleep

    $freeGb = Get-SystemFreeRamGb
    if ($null -ne $freeGb) {
        if ($freeGb -lt 1.2) {
            Stop-OrphanedAutomationBrowsers
        }
        if ($freeGb -lt 0.8 -and -not $script:lowRam) {
            Set-EmergencyLaneClamp
        }
        $script:lowRam = $freeGb -lt 0.8
    }
}

function Get-CalibratedLanesForLaunch([int]$explicitLanes) {
    if ($explicitLanes -gt 0 -and $PSBoundParameters.ContainsKey('Lanes')) {
        return $explicitLanes
    }
    $isSleep = Test-SleepModeEnabled
    if (-not $isSleep) {
        # Daytime (sleepMode=false) -> strict 1 lane
        return 1
    }
    $freeGb = Get-SystemFreeRamGb
    if ($null -eq $freeGb -or $freeGb -lt 1.8) {
        return 1
    }
    if ($freeGb -le 3.5) {
        return 2
    }
    # > 3.5 GB -> 3 lanes (hard cap = 3; never 4 on 8 GB RAM!)
    return 3
}

function Test-StopRequested {
    return (Test-Path -LiteralPath $flagPath) -or (Test-Path -LiteralPath $rootFlagPath)
}

function Test-ProjectScriptProcess($processInfo, [string[]]$scriptPaths) {
    if (-not $processInfo -or -not $processInfo.CommandLine) { return $false }
    $commandLine = ([string]$processInfo.CommandLine).Replace('/', '\')
    foreach ($scriptPath in $scriptPaths) {
        $escapedPath = [regex]::Escape([System.IO.Path]::GetFullPath($scriptPath).Replace('/', '\'))
        if ($commandLine -match "(?:^|[\s`"'])$escapedPath(?:[\s`"']|$)") { return $true }
    }
    return $false
}

function Get-AutoApplyWorker {
    $marathonScript = if ($PSScriptRoot) { Join-Path $PSScriptRoot 'run-overnight-marathon.ts' } else { 'run-overnight-marathon.ts' }
    $workerScripts = @($workerScript, $marathonScript)
    $lockPath = Join-Path $stateDir 'worker.lock'
    if (Test-Path -LiteralPath $lockPath) {
        try {
            $owner = Get-Content -LiteralPath $lockPath -Raw | ConvertFrom-Json
            $ownerProcess = Get-CimInstance Win32_Process -Filter "ProcessId = $([int]$owner.pid)" -ErrorAction Stop
            if ($ownerProcess.Name -eq 'node.exe' -and (Test-ProjectScriptProcess $ownerProcess $workerScripts)) { return $ownerProcess }
        } catch {}
    }
    return Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object {
        Test-ProjectScriptProcess $_ $workerScripts
    } | Select-Object -First 1
}

function Get-RunningSupervisorPid {
    if (Test-Path -LiteralPath $supervisorLock) {
        try {
            $supPid = (Get-Content -LiteralPath $supervisorLock -Raw).Trim()
            if ($supPid -match '^\d+$') {
                $pidInt = [int]$supPid
                $p = Get-CimInstance Win32_Process -Filter "ProcessId = $pidInt" -ErrorAction SilentlyContinue
                if ($p -and ($p.Name -match 'powershell|pwsh') -and (Test-ProjectScriptProcess $p @($supervisorScript))) {
                    return $pidInt
                }
            }
        } catch {}
    }
    return $null
}

function Acquire-SupervisorLock {
    $parentDir = Split-Path -Parent $supervisorLock
    if (-not (Test-Path -LiteralPath $parentDir)) {
        New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
    }
    for ($attempt = 0; $attempt -lt 3; $attempt++) {
        try {
            $stream = [System.IO.File]::Open(
                $supervisorLock,
                [System.IO.FileMode]::CreateNew,
                [System.IO.FileAccess]::ReadWrite,
                [System.IO.FileShare]::Read
            )
            $writer = New-Object System.IO.StreamWriter($stream)
            $writer.WriteLine("$PID")
            $writer.Flush()
            return @{ Stream = $stream; Writer = $writer }
        } catch [System.IO.IOException] {
            $existingPid = Get-RunningSupervisorPid
            if ($existingPid -and $existingPid -ne $PID) {
                return $null
            }
            try {
                Remove-Item -LiteralPath $supervisorLock -Force -ErrorAction Stop
            } catch {
                return $null
            }
            Start-Sleep -Milliseconds 100
        } catch {
            return $null
        }
    }
    return $null
}

if ($CheckOnly) {
    $activeSup = Get-RunningSupervisorPid
    $activeWorker = Get-AutoApplyWorker
    $ramHealthPath = Join-Path $repoRoot 'state/autoapply/ram-health.json'
    $ramHealthUpdatedAt = $null
    $ramHealthAgeSeconds = $null
    try {
        $ramHealth = Get-Content -LiteralPath $ramHealthPath -Raw -ErrorAction Stop | ConvertFrom-Json
        $ramHealthUpdatedAt = [DateTimeOffset]::Parse($ramHealth.timestamp)
        $ramHealthAgeSeconds = [Math]::Max(0, [Math]::Round(([DateTimeOffset]::UtcNow - $ramHealthUpdatedAt).TotalSeconds))
    } catch {}
    [pscustomobject]@{
        StopRequested = Test-StopRequested
        SupervisorPid = $activeSup
        WorkerPid = if ($activeWorker) { $activeWorker.ProcessId } else { $null }
        Worker = $activeWorker
        RamHealthUpdatedAt = $ramHealthUpdatedAt
        RamHealthAgeSeconds = $ramHealthAgeSeconds
        SleepModeEnabled = Test-SleepModeEnabled
        FreeRamGb = Get-SystemFreeRamGb
        CalibratedLanes = Get-CalibratedLanesForLaunch -explicitLanes $Lanes
    }
    return
}

# PID-verified atomic lock acquisition
$lockHandle = Acquire-SupervisorLock
if (-not $lockHandle) {
    $existingSupPid = Get-RunningSupervisorPid
    if ($existingSupPid) {
        Log-Supervisor "Supervisor PID $existingSupPid already running — exiting"
    } else {
        Log-Supervisor "Could not acquire supervisor lock (held by active process or locked) — exiting"
    }
    return
}

try {
    Log-Supervisor "IMMORTAL SUPERVISOR STARTED (PID: $PID)"
    Stop-OrphanedAutomationBrowsers
    $restartDelaySeconds = 5

    while (-not (Test-StopRequested)) {
        Ensure-ProgressMonitor
        Ensure-CaptchaSidecar
        Sync-SleepModeAndExecutionState
        if (Get-AutoApplyWorker) {
            Start-Sleep -Seconds 5
            continue
        }
        $startedAt = Get-Date
        try {
            $daemonLog = Join-Path $logDir "hourly-daemon.log"
            $calibratedLanes = Get-CalibratedLanesForLaunch -explicitLanes $Lanes
            $lanesArg = " --lanes $calibratedLanes"
            $arguments = "/c node --import tsx `"$workerScript`" --profile `"$profilePath`" --state `"$stateDir`" --submit$lanesArg >> `"$daemonLog`" 2>&1"
            $worker = Start-Process -FilePath 'cmd.exe' -ArgumentList $arguments -WorkingDirectory $repoRoot -WindowStyle Hidden -PassThru
            Log-Supervisor "Spawned worker launcher PID $($worker.Id) (lanes: $calibratedLanes); verified node PID is reported by -CheckOnly"
            while (-not $worker.HasExited -and -not (Test-StopRequested)) {
                Ensure-ProgressMonitor
                Ensure-CaptchaSidecar
                Sync-SleepModeAndExecutionState
                Start-Sleep -Seconds 1
                $worker.Refresh()
            }
            if (Test-StopRequested) { break }
            Log-Supervisor "Worker PID $($worker.Id) exited with code $($worker.ExitCode)"
            if (((Get-Date) - $startedAt).TotalSeconds -ge 60) {
                # A worker that ran for a while was healthy: restart it promptly.
                # Backing off here used to double the delay after every good run.
                $restartDelaySeconds = 5
            } else {
                $restartDelaySeconds = [Math]::Min(60, $restartDelaySeconds * 2)
            }
        } catch {
            Log-Supervisor "Launch failed: $($_.Exception.Message)"
            $restartDelaySeconds = [Math]::Min(60, $restartDelaySeconds * 2)
        }
        for ($waited = 0; $waited -lt $restartDelaySeconds -and -not (Test-StopRequested); $waited++) {
            Start-Sleep -Seconds 1
        }
    }
} finally {
    if ($lockHandle) {
        try { $lockHandle.Writer.Dispose() } catch {}
        try { $lockHandle.Stream.Dispose() } catch {}
    }
    if ((Test-Path -LiteralPath $supervisorLock)) {
        try {
            $currentLock = (Get-Content -LiteralPath $supervisorLock -Raw).Trim()
            if ($currentLock -eq "$PID") {
                Remove-Item -LiteralPath $supervisorLock -Force -ErrorAction SilentlyContinue
                Log-Supervisor "IMMORTAL SUPERVISOR STOPPED (PID: $PID)"
            }
        } catch {}
    }
}
