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
    [int]$CleanupEveryCycles = 5,
    [int]$DbMaintEveryCycles = 20,
    [int]$ChromeRecycleHours = 4,
    [int]$ChromePrivateCapMiB = 1800,
    [int]$WeeklyStorageDays = 7,
    [int]$RunawayCommitCapMiB = 1536,
    [int]$RunawayAgeMinutes = 30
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

    function Test-HasActiveApplyLease {
        $nodeExe = (Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1)
        if (-not $nodeExe) { $nodeExe = 'D:\nodejs\node.exe' }
        try {
            $out = ('import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync("state/autoapply/portal-review/queue.sqlite", { readOnly: true }); const n = Number(db.prepare("SELECT COUNT(*) AS n FROM applications WHERE (owner IS NOT NULL AND expires IS NOT NULL AND CAST(expires AS INTEGER) > ?) OR status=''applying''").get(Date.now())?.n || 0); db.close(); console.log(n);' -replace "''applying''", "'applying'") | & $nodeExe --input-type=module - 2>$null
            $parsed = 0
            if ([int]::TryParse(($out | Select-Object -Last 1), [ref]$parsed)) { return ($parsed -gt 0) }
        } catch {}
        return $false
    }

    function Recycle-Chrome9333IfNeeded {
        $now = Get-Date
        $chromeProcs = @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object {
            $_.CommandLine -match 'manual-cu-profile'
        })
        if ($chromeProcs.Count -eq 0) { return 'none' }
        $privMiB = [Math]::Round((($chromeProcs | Measure-Object -Property PrivatePageCount -Sum).Sum / 1MB), 1)
        $oldest = ($chromeProcs | Sort-Object CreationDate | Select-Object -First 1).CreationDate
        $ageHours = if ($oldest) { [Math]::Round(($now - $oldest).TotalHours, 2) } else { 0 }
        if ($privMiB -lt $ChromePrivateCapMiB -and $ageHours -lt $ChromeRecycleHours) { return 'ok' }
        if (Test-HasActiveApplyLease) { return "defer-lease(${privMiB}MiB,${ageHours}h)" }
        # On scheduled age recycle (below private RAM cap), also defer if an active ATS tab is open.
        if ($privMiB -lt $ChromePrivateCapMiB) {
            try {
                $tabs = Invoke-RestMethod -Uri 'http://127.0.0.1:9333/json' -TimeoutSec 2 -ErrorAction Stop
                $activeAts = @($tabs | Where-Object { $_.type -eq 'page' -and $_.url -match '^https?://' -and $_.url -notmatch 'hiringcafe\.com' })
                if ($activeAts.Count -gt 0) { return "defer-tabs($($activeAts.Count),${privMiB}MiB,${ageHours}h)" }
            } catch {}
        }

        $nodeExe = (Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1)
        if (-not $nodeExe) { $nodeExe = 'D:\nodejs\node.exe' }
        # Close stale non-active tabs cleanly before recycling Chrome 9333.
        & $nodeExe scratch/cu-cleanup.mjs --tabs --all-jobs 2>&1 | Out-Null
        Start-Sleep -Milliseconds 600
        foreach ($z in $chromeProcs) {
            try { Stop-Process -Id $z.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
        }
        Start-Sleep -Seconds 1
        Start-Process -FilePath $nodeExe -ArgumentList @('scratch/cu-launch2.mjs') -WorkingDirectory $repoRoot -WindowStyle Hidden | Out-Null
        return "recycled(${privMiB}MiB,${ageHours}h)"
    }

    function Invoke-RunawayGuardian {
        $now = Get-Date
        $notes = @()
        # Warn only on interactive WindowsTerminal; never kill the user's host terminal session.
        foreach ($wt in @(Get-Process -Name 'WindowsTerminal' -ErrorAction SilentlyContinue)) {
            $wtMiB = [Math]::Round($wt.PrivateMemorySize64 / 1MB, 1)
            if ($wtMiB -ge $RunawayCommitCapMiB) {
                $notes += "wt_warn(pid=$($wt.Id),${wtMiB}MiB)"
            }
        }
        # Recycle only clearly orphaned/runaway headless Jobscraper node/python workers.
        $workerRe = '(cu-cleanup\.mjs|cu-run-batch\.mjs|harvest-best-jobs\.ts|harvest-100-hourly-jobs\.ts|harvest-vc-portfolios\.ts|hn-hiring-thread-boards\.mjs|harvest-jobspy\.py)'
        foreach ($p in @(Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(node|python)\.exe$' -and $_.CommandLine -match $workerRe })) {
            if ($p.ProcessId -eq $PID) { continue }
            $privMiB = [Math]::Round(($p.PrivatePageCount / 1MB), 1)
            $ageMin = if ($p.CreationDate) { [Math]::Round(($now - $p.CreationDate).TotalMinutes, 1) } else { 0 }
            if ($privMiB -ge $RunawayCommitCapMiB -or $ageMin -ge $RunawayAgeMinutes) {
                if (Test-HasActiveApplyLease) {
                    $notes += "worker_defer(pid=$($p.ProcessId),${privMiB}MiB,${ageMin}m)"
                    continue
                }
                try {
                    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
                    $notes += "worker_reaped(pid=$($p.ProcessId),${privMiB}MiB,${ageMin}m)"
                } catch {}
            }
        }
        if ($notes.Count -eq 0) { return 'ok' }
        return ($notes -join ';')
    }

    function Invoke-WeeklyStorageCleanupIfDue {
        $stampPath = Join-Path $repoRoot 'state\autoapply\last-storage-cleanup.txt'
        $storageScript = Join-Path $PSScriptRoot 'cleanup-storage.ps1'
        if (-not (Test-Path -LiteralPath $storageScript)) { return 'missing' }
        $due = $true
        if (Test-Path -LiteralPath $stampPath) {
            try {
                $lastRun = [DateTime]::Parse((Get-Content -LiteralPath $stampPath -Raw).Trim())
                if (((Get-Date) - $lastRun).TotalDays -lt $WeeklyStorageDays) { $due = $false }
            } catch {}
        }
        if (-not $due) { return 'fresh' }
        if (Test-HasActiveApplyLease) { return 'defer-lease' }
        try {
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $storageScript -Apply -SkipPkgCaches | Out-Null
            New-Item -ItemType Directory -Force -Path (Split-Path -Parent $stampPath) | Out-Null
            Set-Content -LiteralPath $stampPath -Value (Get-Date -Format 'o') -Encoding UTF8
            return 'applied'
        } catch {
            return 'error'
        }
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
                $cleanArgs = @('scratch/cu-cleanup.mjs','--tabs','--scratch','--queue','--semantic-titles','--ram','--max-tabs','8')
                $deepProbeCycle = ($cycle % ($CleanupEveryCycles * 5) -eq 0)
                if ($deepProbeCycle) {
                    $cleanArgs = @('scratch/cu-cleanup.mjs','--tabs','--scratch','--queue','--semantic-titles','--probe-live','6','--ram','--max-tabs','8')
                }
                if ($cycle % $DbMaintEveryCycles -eq 0) {
                    $cleanArgs += '--db-maint'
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
                $recycleState = Recycle-Chrome9333IfNeeded
                $guardianState = Invoke-RunawayGuardian
                $storageState = Invoke-WeeklyStorageCleanupIfDue
                $supplyState = 'ok'
                if ($cycle -gt 0 -and ($cycle % 15 -eq 0)) {
                    $osS = Get-CimInstance Win32_OperatingSystem
                    $freeMiBS = [Math]::Round($osS.FreePhysicalMemory / 1024, 0)
                    if ($freeMiBS -ge 900) {
                        $qCntRaw = ('import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync("state/autoapply/portal-review/queue.sqlite",{readOnly:true}); console.log(db.prepare("SELECT COUNT(*) AS n FROM applications WHERE status=''queued'' AND normalized_url NOT LIKE ''%myworkday%''").get()?.n||0); db.close();' -replace "''queued''", "'queued'" -replace "''%myworkday%''", "'%myworkday%'") | & $nodeExe --input-type=module - 2>$null
                        $qCnt = 0
                        if ([int]::TryParse(($qCntRaw | Select-Object -Last 1), [ref]$qCnt) -and $qCnt -lt 45) {
                            $tsxCli = Join-Path $repoRoot 'node_modules\tsx\dist\cli.mjs'
                            $bestScript = Join-Path $repoRoot 'scripts\harvest-best-jobs.ts'
                            $hourlyScript = Join-Path $repoRoot 'scripts\harvest-100-hourly-jobs.ts'
                            $vcScript = Join-Path $repoRoot 'scripts\harvest-vc-portfolios.ts'
                            if ((Test-Path -LiteralPath $tsxCli) -and (Test-Path -LiteralPath $bestScript)) {
                                $bp = Start-Process -FilePath $nodeExe -ArgumentList @($tsxCli, $bestScript, '--apply-db', '--with-hiringcafe-cdp') -WorkingDirectory $repoRoot -WindowStyle Hidden -PassThru
                                if ($bp.WaitForExit(180000)) { $supplyState = "best_hc($($bp.ExitCode))" } else { try { $bp.Kill() } catch {}; $supplyState = 'best_hc_timeout' }
                            }
                            if (($cycle % 80 -eq 0) -and (Test-Path -LiteralPath $tsxCli) -and (Test-Path -LiteralPath $hourlyScript)) {
                                $prevSkip = $env:HARVEST_SKIP_BEST_EXT; $env:HARVEST_SKIP_BEST_EXT = '1'
                                $hp = Start-Process -FilePath $nodeExe -ArgumentList @($tsxCli, $hourlyScript) -WorkingDirectory $repoRoot -WindowStyle Hidden -PassThru
                                if ($prevSkip) { $env:HARVEST_SKIP_BEST_EXT = $prevSkip } else { Remove-Item Env:HARVEST_SKIP_BEST_EXT -ErrorAction SilentlyContinue }
                                if ($hp.WaitForExit(180000)) { $supplyState = "$supplyState+hourly($($hp.ExitCode))" } else { try { $hp.Kill() } catch {}; $supplyState = "$supplyState+hourly_timeout" }
                            } elseif ((Test-Path -LiteralPath $tsxCli) -and (Test-Path -LiteralPath $vcScript)) {
                                $vp = Start-Process -FilePath $nodeExe -ArgumentList @($tsxCli, $vcScript, '--add-boards', '--apply-db') -WorkingDirectory $repoRoot -WindowStyle Hidden -PassThru
                                if ($vp.WaitForExit(150000)) { $supplyState = "$supplyState+vc($($vp.ExitCode))" } else { try { $vp.Kill() } catch {} }
                            }
                            if (($cycle % 80 -eq 0) -and (Test-Path -LiteralPath 'C:\Python312\python.exe')) {
                                $sp = Start-Process -FilePath 'C:\Python312\python.exe' -ArgumentList @('scripts/harvest-scrapling-boards.py', '--add-boards', '--pages', '12') -WorkingDirectory $repoRoot -WindowStyle Hidden -PassThru
                                if ($sp.WaitForExit(90000)) { $supplyState = "$supplyState+scrapling($($sp.ExitCode))" } else { try { $sp.Kill() } catch {} }
                            }
                        }
                    }
                }
                if ($recycleState -ne 'ok' -or $guardianState -ne 'ok' -or $storageState -notin @('fresh','missing') -or $supplyState -ne 'ok') {
                    $cleanupState = "$cleanupState chromeRecycle=$recycleState guardian=$guardianState storage=$storageState supply=$supplyState"
                }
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
