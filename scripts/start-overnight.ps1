param(
  [int]$Hours = 8,
  [string]$Ats = "greenhouse,lever,ashby,breezy,workday",
  [switch]$CloseEdge,
  [switch]$CloseIde,
  [switch]$DryPreflight
)

$ErrorActionPreference = "Stop"
Set-Location "D:\Jobscraper-next"

# 1. Single-instance lock check (fail fast if another overnight run is already active)
$overnightLock = "state\autoapply\portal-review\overnight.lock"
New-Item -ItemType Directory -Force -Path (Split-Path $overnightLock) | Out-Null
if (Test-Path $overnightLock) {
  $lockPid = (Get-Content $overnightLock -Raw -ErrorAction SilentlyContinue).Trim()
  if ($lockPid -match '^\d+$' -and (Get-Process -Id ([int]$lockPid) -ErrorAction SilentlyContinue)) {
    throw "Overnight drain is already running under PID $lockPid ($overnightLock). Stop it first before starting a second shift."
  }
}
Set-Content -Path $overnightLock -Value "$PID" -Encoding Ascii

try {
  # 2. Stop daytime supervisor/sidecar cleanly first
  if (Test-Path ".\scripts\stop-autoapply.ps1") {
    .\scripts\stop-autoapply.ps1
  }
  Remove-Item "state\autoapply\portal-review\STOP_AUTOAPPLY.flag" -ErrorAction SilentlyContinue

  # 3. Pre-bed 10-second flight check (disk space + LLM keys + queued backlog + RAM)
  $cFree = [math]::Round((Get-PSDrive C).Free / 1GB, 2)
  $dFree = [math]::Round((Get-PSDrive D).Free / 1GB, 2)
  if ($cFree -lt 2.0 -or $dFree -lt 3.0) {
    throw "Disk preflight failed: C=${cFree}GB free (min 2.0GB), D=${dFree}GB free (min 3.0GB)."
  }

  $llmKeys = @()
  if (Test-Path ".env") {
    $llmKeys = Select-String -Path .env -Pattern "^(GEMINI_API_KEY|GROQ_API_KEY|OPENROUTER_API_KEY)=.+" | ForEach-Object { ($_.Line -split '=')[0].Trim() }
  }
  if ($llmKeys.Count -eq 0 -and -not $env:GEMINI_API_KEY -and -not $env:GROQ_API_KEY -and -not $env:OPENROUTER_API_KEY) {
    throw "LLM preflight failed: no GEMINI_API_KEY, GROQ_API_KEY, or OPENROUTER_API_KEY found in .env or environment."
  }

  Write-Host "[preflight] Disk C=${cFree}GB D=${dFree}GB | ATS=$Ats | LLM Keys=$($llmKeys -join ', ')"
  @'
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync("state/autoapply/portal-review/queue.sqlite");
const sql = `SELECT COALESCE(json_extract(payload, '$.provider'), CASE
  WHEN normalized_url LIKE '%greenhouse.io%' THEN 'greenhouse'
  WHEN normalized_url LIKE '%lever.co%' THEN 'lever'
  WHEN normalized_url LIKE '%ashbyhq.com%' THEN 'ashby'
  WHEN normalized_url LIKE '%breezy.hr%' THEN 'breezy'
  WHEN normalized_url LIKE '%myworkday%' THEN 'workday'
  WHEN normalized_url LIKE '%smartrecruiters%' THEN 'smartrecruiters'
  ELSE 'other' END) AS ats, COUNT(*) AS queued
FROM applications WHERE status='queued' GROUP BY ats ORDER BY queued DESC`;
console.table(db.prepare(sql).all());
db.close();
'@ | & node --input-type=module -

  # 4. Reclaim desktop RAM for the 7.36 GB host (optional flags)
  if ($CloseEdge) {
    Write-Host "[overnight] Closing msedge (~2.3 GB RAM reclaimed)..."
    Get-Process msedge -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  }
  if ($CloseIde) {
    Write-Host "[overnight] Closing Antigravity & language_server (~0.8 GB RAM reclaimed)..."
    Get-Process Antigravity, language_server -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  }

  # 5. Reap any orphaned automation browser processes pointing at our profile dir
  Get-CimInstance Win32_Process | Where-Object {
    ($_.Name -match '^(chrome|chromium|firefox|camoufox)\.exe$') -and
    ($_.CommandLine -match 'state\\autoapply|playwright|camoufox|out\\test-temp')
  } | ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
  }

  # 6. Pin disk/memory/overnight environment variables
  New-Item -ItemType Directory -Force -Path "D:\autoapply-tmp", "D:\playwright-browsers", "out" | Out-Null
  $env:TEMP = "D:\autoapply-tmp"
  $env:TMP = "D:\autoapply-tmp"
  $env:PLAYWRIGHT_BROWSERS_PATH = "D:\playwright-browsers"
  $env:NODE_OPTIONS = "--max-old-space-size=768"

  $env:OVERNIGHT_MODE = "1"
  $env:OVERNIGHT_HOURS = "$Hours"
  $env:OVERNIGHT_ATS = $Ats
  $env:OVERNIGHT_JOB_TIMEOUT_MS = "180000"
  $env:OVERNIGHT_WORKDAY_TIMEOUT_MS = "240000"
  $env:OVERNIGHT_SKIP_SYNC = "1"
  $env:OVERNIGHT_FLUSH_EVERY_N = "5"
  $env:DISABLE_CAPTCHA_SIDECAR = "1"
  $env:LLM_FIELD_RESOLVER = "1"
  $env:ATS_BLOCK_RESOURCES = "1"
  $env:DISABLED_ATS = "amazon"
  $env:CAMOUFOX_ATS = "workday"
  $env:WORKDAY_BROWSER_ENGINE = "camoufox"
  $env:WORKDAY_MAX_RUNS_PER_HOUR = "8"
  $env:SINGLE_PAGE_STEP_TIMEOUT_MS = "150000"
  $env:FIELD_DEADLINE_MS = "5000"

  $availMb = [math]::Round(((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory) / 1024, 0)
  $plannedLanes = if ($availMb -ge 1500) { 2 } else { 1 }
  Write-Host "[overnight] Available RAM: ${availMb} MB -> ${plannedLanes} lane(s) | Shift: ${Hours}h | Sidecar: OFF | LLM Resolver: ON"
  if ($availMb -lt 1500) {
    Write-Warning "Available RAM is under 1500 MB. Run with -CloseEdge -CloseIde before bed to unlock 2-lane speed."
  }

  # 7. Keep Windows awake (screen may sleep, system/network stays awake) for the duration of the shift
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class SleepGuard {
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern uint SetThreadExecutionState(uint esFlags);
  public const uint ES_CONTINUOUS = 0x80000000;
  public const uint ES_SYSTEM_REQUIRED = 0x00000001;
}
"@

  [void][SleepGuard]::SetThreadExecutionState([SleepGuard]::ES_CONTINUOUS -bor [SleepGuard]::ES_SYSTEM_REQUIRED)
  Write-Host "[overnight] Windows SleepGuard active. Launching overnight drain..."

  $drainArgs = @("scripts/drain-backfill-and-hourly.ts", "--overnight", "--hours=$Hours", "--skip-sync")
  if ($DryPreflight) {
    $drainArgs += @("--dry-run", "--max-jobs=2", "--max-cycles=1")
  } else {
    $drainArgs += "--submit"
  }

  $prevEap = $ErrorActionPreference
  $drainExit = 0
  try {
    $ErrorActionPreference = "Continue"
    & node .\node_modules\tsx\dist\cli.mjs @drainArgs 2>&1 | Tee-Object -FilePath "out\overnight-live.log" | ForEach-Object { "$_" }
    $drainExit = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevEap
    [void][SleepGuard]::SetThreadExecutionState([SleepGuard]::ES_CONTINUOUS)
    Write-Host "[overnight] Shift complete. Normal Windows sleep restored. Report: out\overnight-report.md"
  }
  if ($drainExit -ne 0) {
    throw "Overnight drain exited with code $drainExit"
  }
} finally {
  Remove-Item $overnightLock -Force -ErrorAction SilentlyContinue
}
