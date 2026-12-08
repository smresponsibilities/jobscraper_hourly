# scripts/handhold-liveness.ps1 - ONE-CALL liveness check for the poller.
# Reads the last out\submit-100.log line; decides:
#   wedged  (dispatching line older than 12 min) -> kill-and-repair + relaunch
#   dead    (no submit-100 node process, no stop file)   -> relaunch
#   healthy -> report only
# Relaunch env: SUBMIT100_TARGET=800 + agent flags. Output: one LIVENESS line.
$repo = 'D:\Jobscraper-next'
Set-Location $repo
$log = Join-Path $repo 'out\submit-100.log'
$relaunch = {
  $env:SUBMIT100_TARGET = '800'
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
  $ageMin = ((Get-Date) - [DateTime]::Parse($stamp).ToUniversalTime().AddMinutes(0)).TotalMinutes
  # The log timestamp is UTC; compare against UTC now.
  $ageMin = (([DateTime]::UtcNow) - [DateTime]::Parse($stamp)).TotalMinutes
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
