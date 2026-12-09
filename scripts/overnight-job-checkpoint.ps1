# Observation-only hourly checkpoint. Process absence is not proof of safe replay.
$ErrorActionPreference='Stop'
$root=Split-Path $PSScriptRoot
$mutex=[Threading.Mutex]::new($false,'Local\JobscraperOvernightCheckpoint')
$held=$false
try {
  try {$held=$mutex.WaitOne(0)} catch [Threading.AbandonedMutexException] {$held=$true}
  if (!$held) { 'Checkpoint already running'; return }
  $out=Join-Path $root 'out'
  $rows=@(Get-Content (Join-Path $out 'submit-100-results.jsonl') | Where-Object {$_.Trim()} | ForEach-Object {$_ | ConvertFrom-Json})
  if (@($rows | Where-Object {!$_.id -or $_.receiptConfirmed -isnot [bool]}).Count) {throw 'Incomplete batch ledger; reconcile before continuing'}
  $jobs=@($rows | Group-Object id)
  $receipts=@($jobs | Where-Object {$_.Group.receiptConfirmed -contains $true}).Count
  $workers=@(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {$_.CommandLine -match '(?i)(?:^|[\\/\s"])submit-100\.cjs(?:["\s]|$)|scripts[\\/]submit-verified-ready-jobs\.ts(?:["\s]|$)'})
  if (Test-Path (Join-Path $out 'submit-100.stop')) {$action='operator stop'}
  elseif ($receipts -ge 100) {$action='target reached'}
  elseif ($workers.Count) {$action='existing worker owns batch'}
  elseif (Test-Path (Join-Path $out 'submit-100.lock')) {$action='prior ownership unresolved; reconcile'}
  else {$action='no worker observed; operator review required before launch'}
  $line="$(Get-Date -Format o) jobs=$($jobs.Count) confirmed=$receipts/100 action=$action"
  Add-Content (Join-Path $out 'overnight-checkpoints.log') $line
  $line
} finally {if ($held) {$mutex.ReleaseMutex()}; $mutex.Dispose()}
