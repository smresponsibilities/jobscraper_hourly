# One hourly checkpoint shared by the CLI and the scheduled Cline chat.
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
  else {
    $worker=Join-Path $PSScriptRoot 'submit-100.cjs'
    if (!(Select-String -LiteralPath $worker -SimpleMatch '--resume-to-receipts' -Quiet)) {throw 'Receipt-aware launcher missing'}
    $env:SUBMIT100_TARGET='800'; $env:AUTOAPPLY_FORCE_SUBMIT='1'; $env:AUTOAPPLY_CAPTCHA_AGENT='1'
    $process=Start-Process -FilePath (Get-Command node.exe).Source -ArgumentList @( ('"{0}"' -f $worker),'--resume-to-receipts') -WorkingDirectory $root -WindowStyle Hidden -PassThru
    $action="continuation launched pid=$($process.Id)"
  }
  $line="$(Get-Date -Format o) jobs=$($jobs.Count) confirmed=$receipts/100 action=$action"
  Add-Content (Join-Path $out 'overnight-checkpoints.log') $line
  $line
} finally {if ($held) {$mutex.ReleaseMutex()}; $mutex.Dispose()}
