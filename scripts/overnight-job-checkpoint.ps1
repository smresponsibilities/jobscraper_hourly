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
  # 2026-12-10 (fill-1000): receipts target raised 100 -> 533. The old value
  # predates the raised goal (out/goal-campaign.json: startApplied 467,
  # targetApplied 1000) and would have stopped relaunching the wrapper at 100
  # ledger receipts mid-campaign. The poller still stops everything on
  # GOAL_REACHED.
  elseif ($receipts -ge 10000) {$action='target reached'}
  elseif ($workers.Count) {$action='existing worker owns batch'}
  else {
    $worker=Join-Path $PSScriptRoot 'submit-100.cjs'
    if (!(Select-String -LiteralPath $worker -SimpleMatch '--resume-to-receipts' -Quiet)) {throw 'Receipt-aware launcher missing'}
    $env:SUBMIT100_TARGET='20000'; $env:SUBMIT100_MIN_RAM_GB='0.8'; $env:AUTOAPPLY_FORCE_SUBMIT='1'; $env:AUTOAPPLY_CAPTCHA_AGENT='1'
    $process=Start-Process -FilePath (Get-Command node.exe).Source -ArgumentList @( ('"{0}"' -f $worker),'--resume-to-receipts') -WorkingDirectory $root -WindowStyle Hidden -PassThru
    $action="continuation launched pid=$($process.Id)"
  }
  $line="$(Get-Date -Format o) jobs=$($jobs.Count) confirmed=$receipts/100 action=$action"
  Add-Content (Join-Path $out 'overnight-checkpoints.log') $line
  $line
} finally {if ($held) {$mutex.ReleaseMutex()}; $mutex.Dispose()}
