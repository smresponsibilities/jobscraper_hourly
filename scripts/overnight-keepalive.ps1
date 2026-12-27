# scripts/overnight-keepalive.ps1
# Sleep-safe self-healing keepalive for overnight autonomous runs:
# - Prevents Windows standby (ES_CONTINUOUS | ES_SYSTEM_REQUIRED)
# - Restarts Chrome CDP 9333 if closed or wedged (without touching personal Chrome)
# - Restarts up to 2 Cline Auto-Resume watchers bound to Jobscraper-next
# - Sweeps automation Chrome/Camoufox/HITL popups onto Windows Virtual Desktop #2 so Desktop #1 stays clean
# - Runs tab/scratch/queue/orphan-browser cleanup every ~4 minutes
# - Respects STOP_AUTOAPPLY.flag for Playwright daemons; optional -WithWrapper
#   keeps submit-100.cjs running only when STOP_AUTOAPPLY.flag is absent.
param(
    [switch]$WithWrapper,
    [switch]$DeclutterDesktop = $true,
    [int]$IntervalSeconds = 45,
    [int]$CleanupEveryCycles = 5
)

$ErrorActionPreference = 'SilentlyContinue'
$repoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $repoRoot

$stopFile = Join-Path $repoRoot 'out\overnight-keepalive.stop'
$logFile = Join-Path $repoRoot 'out\overnight-keepalive.log'
New-Item -ItemType Directory -Force -Path (Join-Path $repoRoot 'out') | Out-Null

$mutex = [Threading.Mutex]::new($false, 'Local\JobscraperOvernightKeepalive')
$held = $false
try {
    try { $held = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $held = $true }
    if (-not $held) {
        Write-Host 'Overnight keepalive already running.'
        exit 0
    }

    if (-not ([System.Management.Automation.PSTypeName]'Win32SleepKeepalive').Type) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Win32SleepKeepalive {
    [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    public static extern uint SetThreadExecutionState(uint esFlags);
}
'@ -ErrorAction SilentlyContinue
    }
    function Write-Keepalive($msg) {
        $ts = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
        $line = "[$ts] $msg"
        Write-Host $line
        Add-Content -Path $logFile -Value $line -Encoding UTF8
    }

    function Test-Chrome9333Alive {
        try {
            $resp = Invoke-WebRequest -Uri 'http://127.0.0.1:9333/json/version' -TimeoutSec 2 -UseBasicParsing -ErrorAction Stop
            return ($resp.StatusCode -eq 200)
        } catch {
            return $false
        }
    }

    function Ensure-Chrome9333 {
        if (Test-Chrome9333Alive) { return 'ok' }
        Start-Sleep -Seconds 2
        if (Test-Chrome9333Alive) { return 'ok' }

        $os = Get-CimInstance Win32_OperatingSystem
        $freeGb = [Math]::Round($os.FreePhysicalMemory / 1048576, 2)
        if ($freeGb -lt 1.2) {
            $nodePre = (Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1)
            if (-not $nodePre) { $nodePre = 'D:\nodejs\node.exe' }
            if (Test-Path -LiteralPath $nodePre) { & $nodePre scratch/cu-cleanup.mjs --scratch --ram 2>&1 | Out-Null }
            $os = Get-CimInstance Win32_OperatingSystem
            $freeGb = [Math]::Round($os.FreePhysicalMemory / 1048576, 2)
        }
        if ($freeGb -lt 0.68) { return "ram-gated(${freeGb}GB)" }

        $zombies = @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object {
            $_.CommandLine -match 'D:\\computerusemcp\\manual-cu-profile'
        })
        foreach ($z in $zombies) {
            try { Stop-Process -Id $z.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
        }
        if ($zombies.Count -gt 0) { Start-Sleep -Seconds 1 }

        $nodeExe = (Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1)
        if (-not $nodeExe) { $nodeExe = 'D:\nodejs\node.exe' }
        Start-Process -FilePath $nodeExe -ArgumentList @('scratch/cu-launch2.mjs') -WorkingDirectory $repoRoot -WindowStyle Hidden | Out-Null
        return 'restarted'
    }

    $vdScript = Join-Path $PSScriptRoot 'virtual-desktop.ps1'
    if ($DeclutterDesktop -and (Test-Path -LiteralPath $vdScript)) {
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $vdScript -EnsureSecondDesktop -StayOnFirst -MoveAutomationBrowsers | Out-Null
    }

    if (Test-Path -LiteralPath $stopFile) {
        Remove-Item -LiteralPath $stopFile -Force -ErrorAction SilentlyContinue
        Write-Keepalive 'Cleared stale stop file from prior session on fresh startup.'
    }
    Write-Keepalive "Overnight keepalive started (PID=$PID, WithWrapper=$WithWrapper, Declutter=$DeclutterDesktop)."
    $cycle = 0

    while (-not (Test-Path -LiteralPath $stopFile)) {
        try {
            try { [Win32SleepKeepalive]::SetThreadExecutionState(0x80000001) | Out-Null } catch {}

            $chromeState = Ensure-Chrome9333
            $ensureScript = Join-Path $PSScriptRoot 'ensure-cline-auto-resume.ps1'
            if (Test-Path -LiteralPath $ensureScript) {
                & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $ensureScript | Out-Null
            }

            if ($DeclutterDesktop -and (Test-Path -LiteralPath $vdScript)) {
                & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $vdScript -MoveAutomationBrowsers | Out-Null
            }

            $wrapperState = 'paused_by_flag'
            if ($WithWrapper -and -not (Test-Path -LiteralPath (Join-Path $repoRoot 'STOP_AUTOAPPLY.flag')) -and -not (Test-Path -LiteralPath (Join-Path $repoRoot 'state\autoapply\portal-review\STOP_AUTOAPPLY.flag'))) {
                $liveness = Join-Path $PSScriptRoot 'handhold-liveness.ps1'
                if (Test-Path -LiteralPath $liveness) {
                    $wrapperState = (& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $liveness) -join ' '
                }
            } elseif (-not $WithWrapper) {
                $wrapperState = 'not_requested'
            }

            $cleanupState = 'skipped'
            if ($cycle % $CleanupEveryCycles -eq 0) {
                $nodeExe = (Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1)
                if (-not $nodeExe) { $nodeExe = 'D:\nodejs\node.exe' }
                $cleanArgs = @('scratch/cu-cleanup.mjs','--tabs','--scratch','--queue','--ram','--max-tabs','8')
                $deepProbeCycle = ($cycle % ($CleanupEveryCycles * 5) -eq 0)
                if ($deepProbeCycle) {
                    $cleanArgs = @('scratch/cu-cleanup.mjs','--tabs','--scratch','--queue','--probe-live','6','--ram','--max-tabs','8')
                }
                $cleanProc = Start-Process -FilePath $nodeExe -ArgumentList $cleanArgs -WorkingDirectory $repoRoot -WindowStyle Hidden -PassThru
                $waitMs = if ($deepProbeCycle) { 180000 } else { 60000 }
                if ($cleanProc.WaitForExit($waitMs)) {
                    $cleanupState = "ran(exit=$($cleanProc.ExitCode))"
                } else {
                    try { $cleanProc.Kill() } catch {}
                    $cleanupState = 'timeout_killed'
                }
                $cutoff = (Get-Date).AddHours(-6)
                Get-ChildItem (Join-Path $repoRoot 'out') -Filter 'submit100-row-*.log' | Where-Object {
                    $_.LastWriteTime -lt $cutoff
                } | Remove-Item -Force -ErrorAction SilentlyContinue
            }

            if ($chromeState -ne 'ok' -or $cleanupState -ne 'skipped') {
                Write-Keepalive "cycle=$cycle chrome=$chromeState wrapper=[$wrapperState] cleanup=$cleanupState"
            }
        } catch {
            Write-Keepalive "Cycle $cycle warning: $($_.Exception.Message)"
        }

        $cycle++
        for ($s = 0; $s -lt $IntervalSeconds; $s++) {
            if (Test-Path -LiteralPath $stopFile) { break }
            Start-Sleep -Seconds 1
        }
    }

    Write-Keepalive 'Stop file detected; overnight keepalive exiting cleanly.'
} finally {
    try { [Win32SleepKeepalive]::SetThreadExecutionState(0x80000000) | Out-Null } catch {}
    if ($held) { try { $mutex.ReleaseMutex() } catch {} }
    $mutex.Dispose()
}
