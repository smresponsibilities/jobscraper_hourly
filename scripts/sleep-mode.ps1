<#
.SYNOPSIS
    Overnight Sleep Mode Controller for AutoApply on 7.36 GB RAM Host.
.DESCRIPTION
    Controls overnight sleep mode:
    - Prevents Windows sleep via Win32 SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED).
    - Sets state/autoapply/sleep-mode.json (enabled: true/false).
    - Coordinates with health-and-ram-watchdog.ts and immortal-supervisor.ps1:
        FreeRAM < 1.8 GB  -> 1 lane
        1.8 GB - 3.5 GB   -> 2 lanes
        > 3.5 GB          -> 3 lanes (hard cap = 3; never 4 on 8 GB RAM!)
        Emergency floor   -> FreeRAM < 0.8 GB drops to 1 lane & reaps idle browsers.
        Daytime (off)     -> strict 1 lane.
    - On wake (-Off or user input in -AutoIdle): gracefully clamps back to 1 lane at next job boundary.
    - Optional -CloseApps: gracefully closes msedge and Antigravity on explicit -On -CloseApps only.
#>
[CmdletBinding(DefaultParameterSetName = 'Status')]
param(
    [Parameter(ParameterSetName = 'On')]
    [switch]$On,

    [Parameter(ParameterSetName = 'Off')]
    [switch]$Off,

    [Parameter(ParameterSetName = 'AutoIdle')]
    [switch]$AutoIdle,

    [Parameter(ParameterSetName = 'AutoIdle')]
    [int]$IdleMinutes = 15,

    [Parameter(ParameterSetName = 'On')]
    [switch]$CloseApps,

    [Parameter(ParameterSetName = 'Status')]
    [switch]$Status
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$stateDir = Join-Path $repoRoot 'state/autoapply'
$portalReviewDir = Join-Path $stateDir 'portal-review'
$sleepModePath = Join-Path $stateDir 'sleep-mode.json'
$lanesPaths = @(
    (Join-Path $portalReviewDir 'lanes.json'),
    (Join-Path $stateDir 'lanes.json')
)

foreach ($dir in @($stateDir, $portalReviewDir)) {
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
}

# Win32 P/Invoke for Execution State & User Idle Tracking
if (-not ([System.Management.Automation.PSTypeName]'Win32PowerManager').Type) {
    $csharpCode = @'
using System;
using System.Runtime.InteropServices;

public static class Win32PowerManager {
    [Flags]
    public enum EXECUTION_STATE : uint {
        ES_AWAYMODE_REQUIRED = 0x00000040,
        ES_CONTINUOUS = 0x80000000,
        ES_DISPLAY_REQUIRED = 0x00000002,
        ES_SYSTEM_REQUIRED = 0x00000001
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    public static extern EXECUTION_STATE SetThreadExecutionState(EXECUTION_STATE esFlags);

    [StructLayout(LayoutKind.Sequential)]
    public struct LASTINPUTINFO {
        public uint cbSize;
        public uint dwTime;
    }

    [DllImport("user32.dll")]
    public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);

    public static uint GetIdleTimeMs() {
        LASTINPUTINFO lii = new LASTINPUTINFO();
        lii.cbSize = (uint)Marshal.SizeOf(lii);
        if (GetLastInputInfo(ref lii)) {
            uint tickCount = (uint)Environment.TickCount;
            return tickCount - lii.dwTime;
        }
        return 0;
    }

    public static uint SetExecutionKeepAwake() {
        return (uint)SetThreadExecutionState(EXECUTION_STATE.ES_CONTINUOUS | EXECUTION_STATE.ES_SYSTEM_REQUIRED);
    }

    public static uint ResetExecutionNormal() {
        return (uint)SetThreadExecutionState(EXECUTION_STATE.ES_CONTINUOUS);
    }
}
'@
    Add-Type -TypeDefinition $csharpCode -ErrorAction SilentlyContinue
}

function Get-UserIdleMinutes {
    try {
        $ms = [Win32PowerManager]::GetIdleTimeMs()
        return [Math]::Round(($ms / 60000.0), 2)
    } catch {
        return 0.0
    }
}

function Get-HostFreeRamGb {
    try {
        $os = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
        return [Math]::Round(($os.FreePhysicalMemory / 1048576), 2)
    } catch {
        return 0.0
    }
}

function Get-CalibratedLanesForRam([double]$freeGb) {
    if ($freeGb -lt 0.8) {
        return 1
    }
    if ($freeGb -lt 1.8) {
        return 1
    }
    if ($freeGb -le 3.5) {
        return 2
    }
    # > 3.5 GB -> 3 lanes (hard cap = 3; never 4 on 8 GB RAM!)
    return 3
}

function Write-SleepModeState([bool]$enabled, [string]$reason, [bool]$appsClosed = $false) {
    $state = [ordered]@{
        enabled = $enabled
        reason = $reason
        updatedAt = [DateTimeOffset]::UtcNow.ToString("o")
        closeApps = $appsClosed
        hostFreeRamGb = (Get-HostFreeRamGb)
        pid = $PID
    }
    $json = $state | ConvertTo-Json -Depth 3
    Set-Content -LiteralPath $sleepModePath -Value $json -Force
}

function Update-LanesConfiguration([int]$lanes, [string]$reason) {
    $config = [ordered]@{
        reason = $reason
        lanes = $lanes
        updatedAt = [DateTimeOffset]::UtcNow.ToString("o")
    }
    $json = $config | ConvertTo-Json -Depth 3
    foreach ($path in $lanesPaths) {
        try {
            Set-Content -LiteralPath $path -Value $json -Force
        } catch {}
    }
}

function Close-AppsGracefully {
    $targetAppNames = @('msedge', 'Antigravity')
    Write-Host "[SLEEP-MODE] Gracefully closing applications: $($targetAppNames -join ', ')..."
    foreach ($appName in $targetAppNames) {
        $procs = Get-Process -Name $appName -ErrorAction SilentlyContinue
        if (-not $procs) { continue }
        Write-Host "  Sending close message to $($procs.Count) process(es) of $appName..."
        foreach ($p in $procs) {
            if ($p.MainWindowHandle -ne [IntPtr]::Zero) {
                try { $p.CloseMainWindow() | Out-Null } catch {}
            }
        }
    }

    # Wait up to 3 seconds for graceful exit
    Start-Sleep -Seconds 3

    # Force kill any lingering processes of target apps
    foreach ($appName in $targetAppNames) {
        $lingering = Get-Process -Name $appName -ErrorAction SilentlyContinue
        if ($lingering) {
            Write-Host "  Terminating $($lingering.Count) lingering $appName process(es)..."
            foreach ($p in $lingering) {
                try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } catch {}
            }
        }
    }
}

function Enable-SleepMode([string]$reason = 'manual_on', [bool]$closeAppsExplicit = $false) {
    Write-Host "[SLEEP-MODE] Enabling overnight sleep mode (Reason: $reason)..."

    # 1. Prevent Windows sleep
    try {
        [Win32PowerManager]::SetExecutionKeepAwake() | Out-Null
        Write-Host "  Win32 SetThreadExecutionState: ES_CONTINUOUS | ES_SYSTEM_REQUIRED active."
    } catch {
        Write-Warning "  Failed to set execution state: $($_.Exception.Message)"
    }

    # 2. Close apps if explicitly requested
    $appsClosed = $false
    if ($closeAppsExplicit) {
        Close-AppsGracefully
        $appsClosed = $true
    }

    # 3. Write sleep-mode.json
    Write-SleepModeState -enabled $true -reason $reason -appsClosed $appsClosed

    # 4. Calibrate lane table for 7.36 GB host
    $freeRam = Get-HostFreeRamGb
    $calibratedLanes = Get-CalibratedLanesForRam $freeRam
    Update-LanesConfiguration -lanes $calibratedLanes -reason "Sleep mode enabled (FreeRAM: ${freeRam}GB -> ${calibratedLanes} lanes, cap 3)"
    Write-Host "  RAM-safe lane limit set to: $calibratedLanes lanes (Free RAM: ${freeRam} GB, Hard Cap: 3)."
    Write-Host "[SLEEP-MODE] Overnight sleep mode is ON."
}

function Disable-SleepMode([string]$reason = 'manual_off') {
    Write-Host "[SLEEP-MODE] Disabling overnight sleep mode (Reason: $reason)..."

    # 1. Reset execution state
    try {
        [Win32PowerManager]::ResetExecutionNormal() | Out-Null
        Write-Host "  Win32 SetThreadExecutionState: ES_CONTINUOUS restored."
    } catch {
        Write-Warning "  Failed to reset execution state: $($_.Exception.Message)"
    }

    # 2. Write sleep-mode.json
    Write-SleepModeState -enabled $false -reason $reason -appsClosed $false

    # 3. Gracefully clamp back to 1 lane at next job boundary
    Update-LanesConfiguration -lanes 1 -reason "Daytime / wake mode: strictly clamped to 1 lane"
    Write-Host "  Lane capacity clamped to strict 1 lane for daytime operation."
    Write-Host "[SLEEP-MODE] Sleep mode is OFF. Worker clamps to 1 lane at next job boundary."
}

function Show-Status {
    $isEnabled = $false
    $updatedAt = 'Never'
    $reason = 'None'
    if (Test-Path -LiteralPath $sleepModePath) {
        try {
            $data = Get-Content -LiteralPath $sleepModePath -Raw | ConvertFrom-Json
            $isEnabled = [bool]$data.enabled
            $updatedAt = $data.updatedAt
            $reason = $data.reason
        } catch {}
    }
    $freeRam = Get-HostFreeRamGb
    $idleMin = Get-UserIdleMinutes
    $calibratedLanes = if ($isEnabled) { Get-CalibratedLanesForRam $freeRam } else { 1 }

    Write-Host "=== AutoApply Sleep Mode Status ==="
    Write-Host "  Sleep Mode:       $(if ($isEnabled) { 'ENABLED (Overnight)' } else { 'DISABLED (Daytime)' })"
    Write-Host "  Reason:           $reason"
    Write-Host "  Last Updated:     $updatedAt"
    Write-Host "  Free RAM:         $freeRam GB (Host: ~7.36 GB)"
    Write-Host "  Active Lanes:     $calibratedLanes $(if ($isEnabled) { '(Dynamic Overnight 1-3)' } else { '(Strict Daytime 1)' })"
    Write-Host "  User Inactivity:  $idleMin minutes"
}

# --- Action Dispatch ---

if ($On) {
    Enable-SleepMode -reason 'manual_on' -closeAppsExplicit $CloseApps.IsPresent
    return
}

if ($Off) {
    Disable-SleepMode -reason 'manual_off'
    return
}

if ($AutoIdle) {
    Write-Host "[AUTO-IDLE] Starting Auto-Idle background watcher..."
    Write-Host "  Idle Threshold:   $IdleMinutes minutes"
    Write-Host "  Check Interval:   10 seconds"
    Write-Host "  Press Ctrl+C to terminate watcher."

    $sleepActive = $false
    if (Test-Path -LiteralPath $sleepModePath) {
        try {
            $data = Get-Content -LiteralPath $sleepModePath -Raw | ConvertFrom-Json
            $sleepActive = [bool]$data.enabled
        } catch {}
    }

    try {
        while ($true) {
            $idleMin = Get-UserIdleMinutes
            $freeRam = Get-HostFreeRamGb

            if (-not $sleepActive -and $idleMin -ge $IdleMinutes) {
                Write-Host "[AUTO-IDLE] User idle for $([Math]::Round($idleMin, 1))m >= ${IdleMinutes}m. Activating sleep mode..."
                # Explicit -CloseApps is NOT honored on -AutoIdle (per spec: explicit -On -CloseApps only)
                Enable-SleepMode -reason 'auto_idle' -closeAppsExplicit $false
                $sleepActive = $true
            }
            elseif ($sleepActive -and $idleMin -lt 1.0) {
                Write-Host "[AUTO-IDLE] User activity detected ($([Math]::Round($idleMin, 2))m idle). Waking up..."
                Disable-SleepMode -reason 'user_active'
                $sleepActive = $false
            }
            elseif ($sleepActive) {
                # Keep thread execution state alive while in sleep mode
                [Win32PowerManager]::SetExecutionKeepAwake() | Out-Null
                # Dynamically recalibrate lanes if RAM fluctuates
                $calibratedLanes = Get-CalibratedLanesForRam $freeRam
                Update-LanesConfiguration -lanes $calibratedLanes -reason "Auto-idle active (FreeRAM: ${freeRam}GB -> ${calibratedLanes} lanes)"
            }

            Start-Sleep -Seconds 10
        }
    } finally {
        if ($sleepActive) {
            Write-Host "[AUTO-IDLE] Watcher stopped; restoring normal execution state..."
            Disable-SleepMode -reason 'watcher_stopped'
        }
    }
    return
}

# Default: Status
Show-Status
