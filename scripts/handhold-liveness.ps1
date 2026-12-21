# scripts/handhold-liveness.ps1 - ONE-CALL liveness check for the poller.
# Reads the last out\submit-100.log line; decides:
#   wedged  (dispatching line older than 12 min) -> kill-and-repair + relaunch
#   dead    (no submit-100 node process, no stop file)   -> relaunch
#   healthy -> report only
# Relaunch env: SUBMIT100_TARGET=5000 + agent flags (2026-12-09: goal raised to
# applied>=1000; 800 would let the wrapper exit before the new goal).
# 2026-12-09 19:3x IST operator override "fill not wait": dispatch floor lowered
# 1.4 -> 0.8 GB (the 1.4 floor idled the wrapper ~30s/row at 0.9-1.3 GB free;
# attempt-timeout + janitor bound the risk). Output: one LIVENESS line.
$repo = 'D:\Jobscraper-next'
Set-Location $repo
$log = Join-Path $repo 'out\submit-100.log'
$relaunch = {
  $env:SUBMIT100_TARGET = '20000'
  $env:SUBMIT100_MIN_RAM_GB = '0.8'
  $env:AUTOAPPLY_FORCE_SUBMIT = '1'
  $env:AUTOAPPLY_CAPTCHA_AGENT = '1'
  Start-Process -FilePath 'D:\nodejs\node.exe' -ArgumentList 'scripts/submit-100.cjs','--resume-to-receipts' -WorkingDirectory $repo -WindowStyle Hidden
}
function Get-WrapperAlive {
  $p = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'submit-100\.cjs' }
  return ($null -ne $p)
}
$alive = Get-WrapperAlive
if (-not $alive) {
  $stopFile = Join-Path $repo 'out\submit-100.stop'
  if (Test-Path $stopFile) { Write-Output 'LIVENESS operator-stop active; no action'; return }
  $lock = Join-Path $repo 'out\submit-100.lock'
  if (Test-Path $lock) { Remove-Item $lock -Force -ErrorAction SilentlyContinue }
  & $relaunch
  Write-Output 'LIVENESS wrapper dead -> relaunched'
  return
}
$lastLine = (Get-Content $log -Tail 1 -ErrorAction SilentlyContinue) -join ''
$stamp = $null
if ($lastLine -match '\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\]') { $stamp = $Matches[1] }
if ($stamp -and $lastLine -match 'dispatching') {
  # PS 5.1 gotcha: [DateTime]::Parse('...Z') returns a LOCAL-kind DateTime whose
  # raw value is already local wall time. Comparing it against UtcNow produces a
  # NEGATIVE age (detector blind for ~5.5h); comparing Get-Date against it
  # inflates age by the UTC offset (constant false wedges). Convert the parsed
  # stamp back to UTC and subtract UTC-from-UTC.
  $ageMin = ([DateTime]::UtcNow - [DateTime]::Parse($stamp).ToUniversalTime()).TotalMinutes
  if ($ageMin -gt 12) {
    $wpid = $null
    $w = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'submit-100\.cjs' } | Select-Object -First 1
    if ($w) { $wpid = $w.ProcessId }
    if ($wpid) {
      node (Join-Path $repo 'scratch\kill-and-repair.cjs') $wpid 2>&1 | Out-Null
    }
    $lock = Join-Path $repo 'out\submit-100.lock'
    if (Test-Path $lock) { Remove-Item $lock -Force -ErrorAction SilentlyContinue }
    & $relaunch
    Write-Output ("LIVENESS wedged ({0:N1} min silent) -> killed+repaired pid={1} + relaunched" -f $ageMin, $wpid)
    return
  }
}
Write-Output 'LIVENESS worker healthy'
