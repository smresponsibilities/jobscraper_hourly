# Read-only. Run from any directory. Exit 1 if the poller contract fails.
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot
$specs = @(cline schedule list | ConvertFrom-Json | ForEach-Object { $_ } | Where-Object name -eq 'jobscraper-handhold-poller')
if ($LASTEXITCODE -ne 0 -or $specs.Count -ne 1) { throw "Expected one handhold schedule, found $($specs.Count)" }
$s = $specs[0]
$runs = foreach ($file in Get-ChildItem "$env:USERPROFILE/.cline/cron/reports" -Filter '*.md') {
  $h = @{}
  foreach ($line in Get-Content $file.FullName -TotalCount 20) {
    if ($line -match '^([A-Za-z]+):\s*(.*)$') { $h[$Matches[1]] = $Matches[2].Trim('"') }
  }
  if ($h.scheduleId -eq $s.scheduleId -and $h.triggerKind -eq 'schedule') {
    [pscustomobject]@{ time=[datetimeoffset]::Parse($h.startedAt); model=$h.model; status=$h.status; report=$file.Name }
  }
}
$r = $runs | Sort-Object time -Descending | Select-Object -First 1
$task = Get-ScheduledTask -TaskName jobscraper-watchdog
$info = Get-ScheduledTaskInfo -TaskName $task.TaskName
$hub = @(Get-CimInstance Win32_Process -Filter "Name='cline-cli.exe'" | Where-Object CommandLine -match 'cline-hub-daemon')
$state = Get-Content (Join-Path $repo 'out/active-handhold-state.json') -Raw | ConvertFrom-Json
$rawState = Get-Content (Join-Path $repo 'out/active-handhold-state.json') -Raw
if ($rawState -notmatch '"updatedAt"\s*:\s*"([^"]+)"') { throw 'Missing state timestamp' }
$updated = [datetimeoffset]::Parse($Matches[1], [cultureinfo]::InvariantCulture)
$checks = [ordered]@{
  enabled = $s.enabled -eq $true
  cadence = $s.cronPattern -eq '*/30 * * * *' -and $s.timezone -eq 'Asia/Kolkata'
  workspace = $s.cwd -eq $repo -and $s.workspaceRoot -eq $repo
  model = $s.modelSelection.providerId -eq 'free-inference' -and $s.modelSelection.modelId -eq 'glm-5.3-flash'
  serializedSchedule = $s.maxParallel -eq 1
  recentScheduledRun = $null -ne $r -and $r.status -eq 'done' -and $r.model -eq 'free-inference/glm-5.3-flash' -and $r.time -gt [datetimeoffset]::Now.AddMinutes(-45)
  stateFresh = $updated -gt [datetimeoffset]::Now.AddMinutes(-45)
  hubRunning = $hub.Count -gt 0
  watchdog = $task.State -ne 'Disabled' -and $info.LastTaskResult -eq 0 -and $info.LastRunTime -gt (Get-Date).AddMinutes(-3)
}
[pscustomobject]@{ checks=$checks; latestScheduled=$r; stateUpdated=$updated; nextRun=[datetimeoffset]::FromUnixTimeMilliseconds($s.nextRunAt); logonType=[string]$task.Principal.LogonType; timeoutSeconds=$s.timeoutSeconds; reportedSubmits=$state.aggregateSubmits } | ConvertTo-Json -Depth 4
if ($checks.Values -contains $false) {exit 1}

