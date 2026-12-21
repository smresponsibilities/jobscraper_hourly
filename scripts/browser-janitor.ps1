# scripts/browser-janitor.ps1 - kill stray browser trees whose pipeline owner
# is dead. A browser tree is a STRAY only when ALL of these hold:
#   1. It is a root browser process (its parent is not the same browser type).
#   2. Its command line carries a pipeline-owned profile: a user-data-dir under
#      the repo's state/ browser profiles, or a Playwright temp dev profile.
#      User-profile browsers (no pipeline udd) are NEVER touched.
#   3. Walking the parent chain finds NO live node.exe running a pipeline
#      script. A live owner (gate lane, wrapper Q02 child, drain handhold)
#      means the tree is doing work right now - spared.
# Kill = taskkill /T /F on the root. Every decision appends to the heartbeat.
# Idempotent; safe to run every minute from the watchdog.
param([switch]$DryRun)
$repo = 'D:\Jobscraper-next'
$browserRe = '^(?:chrome|chrome-headless-shell|headless_shell|msedge|firefox|camoufox)\.exe$'
$nodeRe = '(prove-100-jobs|submit-100|submit-verified-ready-jobs|drain-handholds|handhold-one|drain-backfill|autoapply\.test|distiller\.test|widgets-readback\.test|browser-and-pdf\.test|perf-and-event-loop\.test|submit-100-wrapper\.test|\.test\.(?:ts|mts|js|mjs|cjs)|--test\b)'
$procs = Get-CimInstance Win32_Process
$byId = @{}
foreach ($p in $procs) { $byId[[int]$p.ProcessId] = $p }
function Test-PipelineUdd([string]$cmd) {
  if ($cmd -match '--user-data-dir="?([^\"]+)') {
    $udd = $Matches[1]
    return ($udd -like "$repo\state*" -or $udd -like "$repo*browser-profile*" -or $udd -like "*playwright_chromiumdev_profile*")
  }
  return $false
}
function Find-OwnerNode($proc) {
  $current = $proc
  $depth = 0
  while ($current -and $depth -lt 12) {
    if ($current.Name -eq 'node.exe' -and $current.CommandLine -match $nodeRe) { return $current }
    $parent = $byId[[int]$current.ParentProcessId]
    if (!$parent -or $parent.CreationDate -ge $current.CreationDate) { return $null }
    $current = $parent
    $depth++
  }
  return $null
}
$roots = $procs | Where-Object {
  $_.Name -match $browserRe -and (
    !$byId[[int]$_.ParentProcessId] -or
    $byId[[int]$_.ParentProcessId].Name -notmatch $browserRe
  )
}
$killed = 0
foreach ($root in $roots) {
  if (!(Test-PipelineUdd ([string]$root.CommandLine))) { continue }   # rule 2
  $owner = Find-OwnerNode $root
  if ($owner) { continue }                                            # rule 3: live owner
  if ($DryRun) {
    Write-Output ("STRAY(dry) pid={0} udd={1}" -f $root.ProcessId, ([string]$root.CommandLine).Substring(0, 80))
    $killed++
    continue
  }
  taskkill /PID $root.ProcessId /T /F 2>&1 | Out-Null
  Write-Output ("KILLED stray tree root={0}" -f $root.ProcessId)
  $killed++
}
Write-Output ("janitor: {0} stray tree(s) {1}" -f $killed, $(if ($DryRun) { '(dry-run)' } else { 'killed' }))
