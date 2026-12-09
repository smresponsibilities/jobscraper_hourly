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
    New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
    try {
        $stream = [System.IO.File]::Open($supervisorLock,[System.IO.FileMode]::CreateNew,[System.IO.FileAccess]::ReadWrite,[System.IO.FileShare]::Read)
        $writer = New-Object System.IO.StreamWriter($stream)
        $writer.WriteLine("$PID")
        $writer.Flush()
        return @{Stream=$stream;Writer=$writer}
    } catch {
        # An unresolved lock is never removed based on a failed process query.
        return $null
    }
}

function Test-LaunchAdmission {
    if (Test-StopRequested) { return $false }
    if (Test-Path -LiteralPath (Join-Path $stateDir 'worker.lock')) { return $false }
    if (Test-Path -LiteralPath (Join-Path $stateDir 'supervisor-launch.pending')) { return $false }
    $registry = Join-Path $repoRoot 'state/autoapply/ram-consumers.json'
    try {
        if (Test-Path -LiteralPath $registry) {
            $doc = Get-Content -LiteralPath $registry -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
            if ($doc.version -ne 1 -or $null -eq $doc.consumers -or @($doc.consumers).Count -gt 0) { return $false }
        }
        $ram = Get-SystemFreeRamGb
        if ($null -eq $ram -or $ram -lt 1.4) { return $false }
        # An unavailable process query must not be interpreted as no worker.
        $workers = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction Stop)
        foreach ($p in $workers) {
            if (-not $p.CommandLine) { return $false }
            if (Test-ProjectScriptProcess $p @($workerScript,(Join-Path $PSScriptRoot 'run-overnight-marathon.ts'))) { return $false }
        }
        return $true
    } catch { return $false }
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
    # This invocation may start one worker. No auto-respawn of a live-submit
    # worker until cross-process settlement and receipt recovery are certified.
    if (-not (Test-LaunchAdmission)) {
        Log-Supervisor "Launch blocked by unresolved ownership, RAM or discovery; review required."
        return
    }
    $launchPath = Join-Path $stateDir 'supervisor-launch.pending'
    $token = [Guid]::NewGuid().ToString('N')
    $launchStream = $null
    try {
        $launchStream = [System.IO.File]::Open($launchPath,[System.IO.FileMode]::CreateNew,[System.IO.FileAccess]::Write,[System.IO.FileShare]::Read)
        $bytes = [Text.Encoding]::UTF8.GetBytes($token)
        $launchStream.Write($bytes,0,$bytes.Length)
        $launchStream.Flush($true)
    } catch {
        Log-Supervisor "Launch intent unavailable; no worker started."
        return
    } finally { if ($launchStream) { $launchStream.Dispose() } }
    try {
        $daemonLog = Join-Path $logDir 'hourly-daemon.log'
        $calibratedLanes = Get-CalibratedLanesForLaunch -explicitLanes $Lanes
        $lanesArg = " --lanes $calibratedLanes"
        if (Test-StopRequested) { return }
        $arguments = "/c node --import tsx `"$workerScript`" --profile `"$profilePath`" --state `"$stateDir`" --submit$lanesArg >> `"$daemonLog`" 2>&1"
        $worker = Start-Process -FilePath 'cmd.exe' -ArgumentList $arguments -WorkingDirectory $repoRoot -WindowStyle Hidden -PassThru -ErrorAction Stop
        Log-Supervisor "Started one owned worker launcher PID $($worker.Id)"
        while (-not $worker.HasExited -and -not (Test-StopRequested)) {
            Sync-SleepModeAndExecutionState
            Start-Sleep -Seconds 1
            $worker.Refresh()
        }
        if (-not $worker.HasExited) {
            Log-Supervisor "Stop requested; worker exit not verified. Launch intent retained."
            return
        }
        Log-Supervisor "Worker exit code $($worker.ExitCode); no automatic restart."
        # Even a zero exit is not proof that descendants or dispatches settled.
        # The durable launch marker is deliberately retained for operator review.
    } catch {
        Log-Supervisor "Worker launch or observation failed; launch intent retained."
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
