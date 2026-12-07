# scripts/measure-chrome-ram.ps1
# CHROME-01/C1 sampler: one JSONL snapshot per invocation of every
# chrome/firefox/camoufox process tree visible to Win32_Process.
# Records PID, parent, role, private bytes, working set, creation time and an
# attributed owner (parent-chain walk to the launching node script). Command
# lines are never emitted (only role + owner + owner-token presence) so the
# sample stays redactable. Read-only: never terminates anything.
param(
    [string]$Label = 'manual',
    [string]$OutFile = '',
    [int]$Repeat = 1,
    [int]$IntervalMs = 500
)
$ErrorActionPreference = 'SilentlyContinue'
if (-not $OutFile) {
    $repoRoot = Split-Path -Parent $PSScriptRoot
    $OutFile = Join-Path $repoRoot 'out/chrome-ram-samples.jsonl'
}
$outDir = Split-Path -Parent $OutFile
if ($outDir -and -not (Test-Path -LiteralPath $outDir)) { New-Item -ItemType Directory -Path $outDir -Force | Out-Null }

function Get-RamSnapshot([string]$sampleLabel) {
    $all = @(Get-CimInstance Win32_Process)
    $byPid = @{}
    foreach ($p in $all) { $byPid[[int]$p.ProcessId] = $p }

    $os = Get-CimInstance Win32_OperatingSystem
    $freeRamGb = [Math]::Round($os.FreePhysicalMemory / 1048576, 2)
    $totalRamGb = [Math]::Round($os.TotalVisibleMemorySize / 1048576, 2)

    $browsers = @($all | Where-Object { $_.Name -in @('chrome.exe', 'firefox.exe', 'camoufox.exe') })

    # Private bytes per PID via Get-Process (Win32_Process has no private bytes).
    $pmMap = @{}
    $wsMap = @{}
    if ($browsers.Count -gt 0) {
        $ids = @($browsers | ForEach-Object { [int]$_.ProcessId })
        $gps = @(Get-Process -Id $ids)
        foreach ($gp in $gps) {
            $pmMap[[int]$gp.Id] = [double]$gp.PrivateMemorySize64
            $wsMap[[int]$gp.Id] = [double]$gp.WorkingSet64
        }
    }

    function Get-Owner([System.Management.Automation.PSObject]$proc) {
        # Walk the parent chain (bounded) to attribute this browser to its launcher.
        $seen = @{}
        $current = $proc
        for ($depth = 0; $depth -lt 8; $depth++) {
            $ppid = [int]$current.ParentProcessId
            if ($ppid -le 0 -or $seen.ContainsKey($ppid)) { return 'unknown' }
            $seen[$ppid] = $true
            $parent = $byPid[$ppid]
            if (-not $parent) { return 'unknown' }
            $pn = [string]$parent.Name
            if ($pn -in @('chrome.exe', 'firefox.exe', 'camoufox.exe')) { $current = $parent; continue }
            if ($pn -eq 'node.exe') {
                $cl = [string]$parent.CommandLine
                if ($cl -match 'submit-verified-ready-jobs') { return 'single-job-worker' }
                if ($cl -match 'prove-100') { return 'prove-100-gate' }
                if ($cl -match 'drain-backfill') { return 'drain-worker' }
                if ($cl -match 'drain-handholds') { return 'handhold-drain' }
                if ($cl -match 'captcha-agent') { return 'captcha-agent' }
                if ($cl -match 'handhold-job') { return 'handhold-job' }
                if ($cl -match 'chrome-cleanup-probe|measure-chrome-ram') { return 'local-probe' }
                return 'node-other'
            }
            return ('nonnode:' + $pn)
        }
        return 'unknown'
    }


    $processes = @()
    foreach ($b in $browsers) {
        $cl = [string]$b.CommandLine
        $role = 'browser-main'
        if ($cl -match '--type=renderer') { $role = 'renderer' }
        elseif ($cl -match '--type=gpu-process') { $role = 'gpu' }
        elseif ($cl -match '--type=utility') { $role = 'utility' }
        elseif ($cl -match '--type=crashpad-handler') { $role = 'crashpad' }
        elseif ($cl -match '--type=') { $role = 'child-other' }
        $hasOwnerToken = $cl -match '--autoapply-owner='
        $processes += [pscustomobject]@{
            pid = [int]$b.ProcessId
            ppid = [int]$b.ParentProcessId
            name = [string]$b.Name
            role = $role
            owner = Get-Owner $b
            ownerToken = [bool]$hasOwnerToken
            createdAt = $b.CreationDate
            privateMb = if ($null -ne $pmMap[[int]$b.ProcessId]) { [Math]::Round($pmMap[[int]$b.ProcessId] / 1MB, 1) } else { $null }
            wsMb = if ($null -ne $wsMap[[int]$b.ProcessId]) { [Math]::Round($wsMap[[int]$b.ProcessId] / 1MB, 1) } else { $null }
        }
    }

    $roots = @($processes | Where-Object { $_.role -eq 'browser-main' })
    $children = @($processes | Where-Object { $_.role -ne 'browser-main' })
    $unknown = @($processes | Where-Object { $_.owner -eq 'unknown' })
    $privateOf = { param($list) [Math]::Round((($list | Measure-Object privateMb -Sum).Sum), 1) }
    $summary = [pscustomobject]@{
        at = (Get-Date).ToUniversalTime().ToString('o')
        label = $sampleLabel
        freeRamGb = $freeRamGb
        totalRamGb = $totalRamGb
        processCount = $processes.Count
        roots = @{ count = $roots.Count; privateMb = (& $privateOf $roots); wsMb = [Math]::Round((($roots | Measure-Object wsMb -Sum).Sum), 1) }
        children = @{ count = $children.Count; privateMb = (& $privateOf $children); wsMb = [Math]::Round((($children | Measure-Object wsMb -Sum).Sum), 1) }
        unknown = @{ count = $unknown.Count; privateMb = (& $privateOf $unknown) }
        byOwner = @($processes | Group-Object owner | ForEach-Object { [pscustomobject]@{ owner = $_.Name; count = $_.Count; privateMb = (& $privateOf $_.Group) } })
        byRole = @($processes | Group-Object role | ForEach-Object { [pscustomobject]@{ role = $_.Name; count = $_.Count; privateMb = (& $privateOf $_.Group) } })
        processes = $processes
    }
    return $summary
}

for ($i = 0; $i -lt $Repeat; $i++) {
    if ($i -gt 0) { Start-Sleep -Milliseconds $IntervalMs }
    $snapshot = Get-RamSnapshot $Label
    $line = $snapshot | ConvertTo-Json -Compress -Depth 6
    Add-Content -LiteralPath $OutFile -Value $line -Encoding utf8
    Write-Output ($snapshot | Select-Object at, label, freeRamGb, processCount, byOwner, byRole | ConvertTo-Json -Compress -Depth 4)
}
