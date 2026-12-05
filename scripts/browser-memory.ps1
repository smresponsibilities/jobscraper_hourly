# Read-only snapshot. Working sets include shared pages and vary over time.
$processes = Get-CimInstance Win32_Process
$byId = @{}
foreach ($process in $processes) { $byId[[int]$process.ProcessId] = $process }
$browser = '^(?:chrome|chrome-headless-shell|headless_shell|msedge|firefox|camoufox)\.exe$'
$trees = foreach ($process in $processes) {
  if ($process.Name -notmatch $browser) { continue }
  $current = $process
  $root = $current.ProcessId
  $owner = 'Unattributed'
  while ($current) {
    if ($current.Name -match $browser) { $root = $current.ProcessId }
    if ($current.Name -eq 'node.exe' -and $current.CommandLine -match '(prove-100-jobs|drain-handholds|handhold-one|portal-snapshots\.test)') {
      $owner = $Matches[1]
      break
    }
    $parent = $byId[[int]$current.ParentProcessId]
    if (!$parent -or $parent.CreationDate -ge $current.CreationDate) { break }
    $current = $parent
  }
  [pscustomobject]@{ Owner=$owner; Root=$root; Engine=$process.Name; Bytes=[long]$process.WorkingSetSize }
}
$os = Get-CimInstance Win32_OperatingSystem
"Available physical memory: $([math]::Round($os.FreePhysicalMemory / 1024)) MiB"
$trees | Group-Object Owner,Root,Engine | ForEach-Object {
  [pscustomobject]@{ Owner=$_.Group[0].Owner; BrowserRoot=$_.Group[0].Root; Engine=$_.Group[0].Engine; Processes=$_.Count; WorkingSetMiB=[math]::Round(($_.Group | Measure-Object Bytes -Sum).Sum / 1MB) }
} | Sort-Object WorkingSetMiB -Descending | Format-Table -AutoSize
