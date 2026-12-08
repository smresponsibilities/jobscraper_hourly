# scripts/handhold-mail.ps1 - ONE-CALL mail reconciliation for the poller.
# 2-hour gate on out\workhorse-mail-reconciliation.json mtime; then chain:
#   reconcile-mail.ts -> match-mail-queue.cjs -> ack-autoreconcile.mjs (DRY-RUN).
# Output: the chain's CONVERT/SKIP lines (the main agent audits and runs --apply).
$repo = 'D:\Jobscraper-next'
Set-Location $repo
$json = Join-Path $repo 'out\workhorse-mail-reconciliation.json'
if (Test-Path $json) {
  $ageH = ((Get-Date) - (Get-Item $json).LastWriteTime).TotalHours
  if ($ageH -lt 2) {
    Write-Output ("MAIL skipped (last reconciliation {0:N1}h ago, gate 2h)" -f $ageH)
    return
  }
}
node --import tsx scratch\reconcile-mail.ts 2>&1 | Select-Object -Last 2
node scratch\match-mail-queue.cjs 2>&1 | Select-Object -Last 1
node scratch\ack-autoreconcile.mjs 2>&1 | Select-Object -Last 6
Write-Output 'MAIL reconciliation pass complete (dry-run; main agent runs --apply after audit)'
