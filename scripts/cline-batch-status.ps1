$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot
$rows = @(Get-Content (Join-Path $repo 'out/submit-100-results.jsonl') | Where-Object { $_.Trim() } | ForEach-Object { $_ | ConvertFrom-Json })
$jobs = @($rows | Group-Object id)
$confirmed = @($jobs | Where-Object { $_.Group.receiptConfirmed -contains $true }).Count
$last = Get-Content (Join-Path $repo 'out/submit-100.log') -Tail 1
"Distinct completed=$($jobs.Count); confirmed in batch ledger=$confirmed; latest=$last"
