# Update the existing workspace poller in place. Never create a second schedule.
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath((Split-Path $PSScriptRoot))
function Read-Poller {
  $raw = cline schedule list
  if ($LASTEXITCODE) { throw 'Cline schedule inventory failed' }
  $found = @($raw | ConvertFrom-Json | ForEach-Object { $_ } | Where-Object {
    $_.cwd -and [IO.Path]::GetFullPath($_.cwd).TrimEnd('\') -eq $root.TrimEnd('\') -and
    ($_.name -eq 'jobscraper-handhold-poller' -or $_.prompt -match 'cline-batch-status\.ps1|10-minute-timebox jobscraper handhold poller')
  })
  if ($found.Count -ne 1) { throw "Expected one matching schedule. Found $($found.Count). Inspect IDs before making changes." }
  $found[0]
}
$s = Read-Poller
$prompt = 'In D:\Jobscraper-next run powershell -NoProfile -File scripts\overnight-job-checkpoint.ps1 exactly once. Return its single line and finish. The script owns continuation and the 100-confirmed stop condition. On error report it once. Do not launch other workers.'
function Matches-Policy($s) {
  $s.enabled -and $s.cronPattern -eq '0 * * * *' -and $s.timezone -eq 'Asia/Kolkata' -and $s.prompt -ceq $prompt -and $s.maxParallel -eq 1 -and $s.timeoutSeconds -eq 90 -and $s.modelSelection.modelId -eq 'glm-5.3-flash' -and $s.modelSelection.providerId -eq 'free-inference'
}
if ($s.timezone -ne 'Asia/Kolkata') { throw 'Review unexpected timezone before applying' }
if (!(Matches-Policy $s)) {
  cline schedule update $s.scheduleId --mode act --enabled --provider free-inference --model glm-5.3-flash --cron '0 * * * *' --timeout 90 --max-parallel 1 --cwd $root --workspace $root --prompt $prompt --json | Out-Null
  if ($LASTEXITCODE) { throw 'Schedule update failed' }
}
$verified = Read-Poller
if ($verified.scheduleId -ne $s.scheduleId -or !(Matches-Policy $verified)) { throw 'Schedule readback mismatch' }
"Verified $($verified.scheduleId), hourly Asia/Kolkata, parallel=1, next=$([DateTimeOffset]::FromUnixTimeMilliseconds($verified.nextRunAt).ToOffset([TimeSpan]::FromMinutes(330)))"

