# Read-only progress logger. Held OS lock prevents duplicate monitors.
param([switch]$Once, [switch]$ConsoleOnly, [int]$SupervisorPid)
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$stateDir = Join-Path $repoRoot 'state/autoapply/portal-review'
$logDir = Join-Path $repoRoot 'out'
$logPath = Join-Path $logDir 'supervisor.log'
$reportScript = Join-Path $PSScriptRoot 'report-live-status.mjs'
$monitorLock = Join-Path $stateDir 'progress-monitor.lock'
$lockStream = $null

function Test-ProgressStop {
    return (Test-Path -LiteralPath (Join-Path $stateDir 'STOP_AUTOAPPLY.flag')) -or (Test-Path -LiteralPath (Join-Path $repoRoot 'STOP_AUTOAPPLY.flag'))
}

function Get-OwnedProcessStatus($lockPath, $commandPattern) {
    try {
        $owner = (Get-Content -LiteralPath $lockPath -Raw).Trim()
        if ($owner.StartsWith('{')) { $owner = ($owner | ConvertFrom-Json).pid }
        if ("$owner" -notmatch '^\d+$') { return 'unknown' }
        $process = Get-CimInstance Win32_Process -Filter "ProcessId = $([int]$owner)" -ErrorAction Stop
        if ($process -and $process.CommandLine -match $commandPattern) { return "running($owner)" }
        return 'down'
    } catch { return 'unknown' }
}

# Attach only a short-lived child to the existing console; leave the caller attached.
if ($ConsoleOnly) {
    $message = [Console]::In.ReadToEnd()
    $owner = (Get-Content -LiteralPath (Join-Path $stateDir 'supervisor.lock') -Raw).Trim()
    $target = Get-CimInstance Win32_Process -Filter "ProcessId = $SupervisorPid" -ErrorAction Stop
    if ($owner -ne "$SupervisorPid" -or -not $target -or $target.CommandLine -notmatch 'immortal-supervisor\.ps1') {
        throw 'Console target is not the current project supervisor'
    }
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class ProgressConsole {
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool FreeConsole();
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool AttachConsole(uint pid);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool WriteConsoleW(IntPtr handle, string text, uint length, out uint written, IntPtr reserved);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    public static void Write(int pid, string text) {
        FreeConsole();
        if (!AttachConsole((uint)pid)) throw new Win32Exception(Marshal.GetLastWin32Error());
        IntPtr output = new IntPtr(-1);
        try {
            output = CreateFileW("CONOUT$", 0x40000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
            if (output == new IntPtr(-1)) throw new Win32Exception(Marshal.GetLastWin32Error());
            uint written;
            if (!WriteConsoleW(output, text, (uint)text.Length, out written, IntPtr.Zero) || written != text.Length)
                throw new Win32Exception(Marshal.GetLastWin32Error());
        } finally {
            if (output != new IntPtr(-1)) CloseHandle(output);
            FreeConsole();
        }
    }
}
'@
    [ProgressConsole]::Write($SupervisorPid, $message)
    exit 0
}

try {
    New-Item -ItemType Directory -Path $logDir -Force | Out-Null
    if (-not $Once) {
        try {
            $lockStream = [System.IO.File]::Open($monitorLock, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::Read)
            $lockStream.SetLength(0)
            $bytes = [System.Text.Encoding]::UTF8.GetBytes("$PID")
            $lockStream.Write($bytes, 0, $bytes.Length)
            $lockStream.Flush()
        } catch [System.IO.IOException] { return }
    }
    while ($Once -or -not (Test-ProgressStop)) {
        try {
            $raw = & node $reportScript --half-hour --state $stateDir
            if ($LASTEXITCODE -ne 0) { throw "Progress reader exited with code $LASTEXITCODE" }
            $snapshot = ($raw -join "`n") | ConvertFrom-Json
            $supervisor = Get-OwnedProcessStatus (Join-Path $stateDir 'supervisor.lock') 'immortal-supervisor\.ps1'
            $worker = Get-OwnedProcessStatus (Join-Path $stateDir 'worker.lock') 'drain-backfill-and-hourly|run-overnight-marathon'
            $history = if ($snapshot.historyAvailable) { 'available' } else { 'missing' }
            $line = "[$($snapshot.at)] [PROGRESS 30m] supervisor=$supervisor worker=$worker completed_attempts=$($snapshot.completedAttempts) jobs_filled=$($snapshot.jobsFilled) confirmed_submissions=$($snapshot.confirmedSubmissions) fields_filled=$($snapshot.fieldsFilled) failed_attempts=$($snapshot.failedAttempts) review_attempts=$($snapshot.reviewAttempts) queue_applied=$([int]$snapshot.queue.applied) queue_queued=$([int]$snapshot.queue.queued) queue_in_flight=$([int]$snapshot.queue.applying) last_completed=$($snapshot.lastCompletedAt) history=$history malformed_lines=$($snapshot.malformedLines)"
            $localTime = [DateTimeOffset]::Parse($snapshot.at).ToOffset([TimeSpan]::FromMinutes(330)).ToString('yyyy-MM-dd HH:mm:ss')
            $display = "[$localTime IST] [LAST 30m] Completed: $($snapshot.completedAttempts) | Jobs filled: $($snapshot.jobsFilled) | Confirmed submitted: $($snapshot.confirmedSubmissions) | Fields filled: $($snapshot.fieldsFilled)" + [Environment]::NewLine + "Supervisor: $supervisor | Worker: $worker | Failed: $($snapshot.failedAttempts) | Review: $($snapshot.reviewAttempts) | Total applied: $([int]$snapshot.queue.applied)"
            $consoleStatus = 'unavailable'
            if ($supervisor -match '^running\((\d+)\)$') {
                $consolePid = [int]$Matches[1]
                try {
                    $consoleOutput = $display | & powershell.exe -NoProfile -File $PSCommandPath -ConsoleOnly -SupervisorPid $consolePid 2>&1
                    if ($LASTEXITCODE -ne 0) { throw ($consoleOutput -join ' ') }
                    $consoleStatus = 'delivered'
                } catch { $consoleStatus = 'failed'; Write-Warning "Supervisor console delivery failed: $($_.Exception.Message)" }
            }
            Add-Content -LiteralPath $logPath -Value "$line console=$consoleStatus" -ErrorAction Stop
        } catch {
            $message = ($_.Exception.Message -replace '[\r\n]+', ' ')
            Add-Content -LiteralPath $logPath -Value "[$([DateTimeOffset]::UtcNow.ToString('o'))] [PROGRESS ERROR] $message" -ErrorAction Continue
        }
        if ($Once) { break }
        $nextReport = [DateTimeOffset]::UtcNow.AddMinutes(30)
        while (-not (Test-ProgressStop) -and [DateTimeOffset]::UtcNow -lt $nextReport) { Start-Sleep -Seconds 5 }
    }
} finally {
    if ($lockStream) { $lockStream.Dispose() }
}
