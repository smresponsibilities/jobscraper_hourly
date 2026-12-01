# scripts/start-clean-autoapply.ps1
param(
  [int]$Lanes = 0,
  [int]$MaxJobs = 60
)
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)
$env:AUTOAPPLY_DISABLE_HITL_POPUP = '1'
New-Item -ItemType Directory -Force -Path 'out' | Out-Null
$stopFlag = 'state/autoapply/portal-review/STOP_AUTOAPPLY.flag'
if (Test-Path $stopFlag) { Remove-Item $stopFlag -Force }
$cmdArgs = @('--import', 'tsx', 'scripts/drain-backfill-and-hourly.ts', '--max-jobs', $MaxJobs)
if ($Lanes -gt 0) { $cmdArgs += @('--lanes', $Lanes) }
Write-Host "[LAUNCHER] Starting drain-backfill-and-hourly.ts (HITL popup disabled for unattended mode)..."
& node @cmdArgs 2>&1 | Tee-Object -FilePath 'out/worker-live.log' -Append
