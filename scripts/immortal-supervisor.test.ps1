$ErrorActionPreference = 'Stop'
$sourcePath = Join-Path $PSScriptRoot 'immortal-supervisor.ps1'
$tokens = $null
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($sourcePath, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw $parseErrors[0].Message }

function Assert($condition, $message) { if (-not $condition) { throw $message } }
foreach ($name in @('Test-ProjectScriptProcess', 'Get-AutoApplyWorker', 'Set-EmergencyLaneClamp', 'Sync-SleepModeAndExecutionState', 'Get-CalibratedLanesForLaunch', 'Stop-OrphanedAutomationBrowsers')) {
    $definition = $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)[0]
    Invoke-Expression $definition.Extent.Text
}

$sandbox = Join-Path ([System.IO.Path]::GetTempPath()) ('supervisor-test-' + [Guid]::NewGuid().ToString('N'))
# immortal-supervisor.ps1 sets $env:TEMP='D:\autoapply-tmp' at script top; when it is
# dot-run in-session below, GetTempPath() would flip. Capture the real temp root now.
$script:testTempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath())
$scripts = Join-Path $sandbox 'scripts'
$stateDir = Join-Path $sandbox 'state/autoapply/portal-review'
New-Item -ItemType Directory -Path $scripts, $stateDir -Force | Out-Null
$workerScript = Join-Path $scripts 'drain-backfill-and-hourly.ts'
$testSupervisor = Join-Path $scripts 'immortal-supervisor.ps1'
Copy-Item -LiteralPath $sourcePath -Destination $testSupervisor
$global:cimProcesses = @()
$global:launchedWorkers = 0
$global:sandboxStop = Join-Path $stateDir 'STOP_AUTOAPPLY.flag'
$repoRoot = $sandbox
$script:freeGb = 0.5
$script:sleepEnabled = $false
$script:lowRamLogs = 0

function Get-SystemFreeRamGb { $script:freeGb }
function Test-SleepModeEnabled { $script:sleepEnabled }
function Log-Supervisor($message) { $script:lowRamLogs++ }

function Get-CimInstance {
    param($ClassName, $Filter, $ErrorAction)
    if ($Filter -match 'ProcessId\s*=\s*(\d+)') {
        return $global:cimProcesses | Where-Object { $_.ProcessId -eq [int]$matches[1] }
    }
    return $global:cimProcesses
}
function Start-Process {
    param($FilePath, $ArgumentList, $WorkingDirectory, $WindowStyle, [switch]$PassThru)
    if ($FilePath -eq 'cmd.exe') { $global:launchedWorkers++ }
    return [pscustomobject]@{ Id = 7000 + $global:launchedWorkers; HasExited = $true; ExitCode = 1 }
}
function Start-Sleep {
    param($Seconds, $Milliseconds)
    if ($global:launchedWorkers -ge 2 -and $global:sandboxStop) { Set-Content -LiteralPath $global:sandboxStop -Value 'test stop' }
}

try {
    Sync-SleepModeAndExecutionState
    Sync-SleepModeAndExecutionState
    Assert ($script:lowRamLogs -eq 1) 'Sustained low RAM should clamp once'
    Assert ((Get-Content -LiteralPath (Join-Path $stateDir 'lanes.json') -Raw | ConvertFrom-Json).lanes -eq 1) 'Low RAM should clamp lanes'
    $script:freeGb = 1.0
    Sync-SleepModeAndExecutionState
    $script:freeGb = 0.5
    Sync-SleepModeAndExecutionState
    Assert ($script:lowRamLogs -eq 2) 'New low RAM episode should clamp again'
    $script:sleepEnabled = $true
    Assert ((Get-CalibratedLanesForLaunch 0) -eq 1) 'Low RAM sleep-mode launch should use one lane'
    $script:freeGb = $null
    Assert ((Get-CalibratedLanesForLaunch 0) -eq 1) 'Unavailable RAM reading should use one lane'
    $script:sleepEnabled = $false

    $good = [pscustomobject]@{ Name = 'node.exe'; ProcessId = 12; CommandLine = "node --import tsx `"$workerScript`" --submit" }
    $foreign = [pscustomobject]@{ Name = 'node.exe'; ProcessId = 13; CommandLine = 'node D:\another-project\scripts\drain-backfill-and-hourly.ts' }
    Assert (Test-ProjectScriptProcess $good @($workerScript)) 'Owned worker must match'
    Assert (-not (Test-ProjectScriptProcess $foreign @($workerScript))) 'Other workspace must not match'
    Assert (-not (Test-ProjectScriptProcess ([pscustomobject]@{CommandLine = "node `"$workerScript.backup`""}) @($workerScript))) 'Script suffix must not match'
    $global:cimProcesses = @($foreign, $good)
    Set-Content -LiteralPath (Join-Path $stateDir 'worker.lock') -Value '{"pid":13}'
    Assert ((Get-AutoApplyWorker).ProcessId -eq 12) 'Foreign lock owner must not hide actual project worker'
    Remove-Item -LiteralPath (Join-Path $stateDir 'worker.lock')

    # T5/C3: reaper verification on a synthetic inventory. Fakes replace
    # Stop-Process/Get-Process so nothing real is ever touched.
    $script:killedPids = @()
    $script:denyPid = 0
    function Stop-Process { param($Id, $Force) if ($script:denyPid -eq $Id) { throw "Access is denied" } $script:killedPids += [int]$Id }
    function Get-Process { param($Id) return $null }  # terminated targets verify as gone

    $tokenDead = 'aaaaaaaa-0000-0000-0000-000000000001'
    $tokenLive = 'bbbbbbbb-0000-0000-0000-000000000002'
    $registryPath = Join-Path $repoRoot 'state/autoapply/browser-owner-registry.jsonl'
    Set-Content -LiteralPath $registryPath -Value (@(
        ('{"token":"' + $tokenDead + '","workerPid":99999999,"at":"2026-12-06T00:00:00Z"}'),
        ('{"token":"' + $tokenLive + '","workerPid":12,"at":"2026-12-06T00:00:00Z"}')
    ) -join "`n")

    $markedOrphan   = [pscustomobject]@{ Name = 'chrome.exe'; ProcessId = 301; ParentProcessId = 99999998; CommandLine = "chrome --headless=new --autoapply-owner=$tokenDead --user-data-dir=C:\t\p1" }
    $protectedLive  = [pscustomobject]@{ Name = 'chrome.exe'; ProcessId = 302; ParentProcessId = 99999998; CommandLine = "chrome --headless=new --autoapply-owner=$tokenLive --user-data-dir=C:\t\p2" }
    $pidReuse       = [pscustomobject]@{ Name = 'chrome.exe'; ProcessId = 303; ParentProcessId = 99999998; CommandLine = "chrome --autoapply-owner=cccccccc-0000-0000-0000-000000000003 --user-data-dir=C:\t\p3" }
    $rendererChild  = [pscustomobject]@{ Name = 'chrome.exe'; ProcessId = 304; ParentProcessId = 301; CommandLine = 'chrome --type=renderer --autoapply-owner=' + $tokenDead }
    $unrelatedHead  = [pscustomobject]@{ Name = 'chrome.exe'; ProcessId = 305; ParentProcessId = 99999998; CommandLine = 'chrome --headless=new --other-app-tool=C:\x' }
    $personal       = [pscustomobject]@{ Name = 'chrome.exe'; ProcessId = 306; ParentProcessId = 99999998; CommandLine = 'chrome --profile-directory="Default" --start-page' }
    $deniedTarget   = [pscustomobject]@{ Name = 'camoufox.exe'; ProcessId = 307; ParentProcessId = 99999998; CommandLine = 'camoufox --profile C:\t\cam' }
    $nodeWorker     = [pscustomobject]@{ Name = 'node.exe'; ProcessId = 12; ParentProcessId = 1; CommandLine = 'node --import tsx D:\sandbox\scripts\drain-backfill-and-hourly.ts --submit' }
    # PID reuse case: registry owner pid 12 (live as a node worker here) reuses the pid — fail safe.
    Set-Content -LiteralPath $registryPath -Value (@(
        ('{"token":"' + $tokenDead + '","workerPid":99999999,"at":"2026-12-06T00:00:00Z"}'),
        ('{"token":"' + $tokenLive + '","workerPid":12,"at":"2026-12-06T00:00:00Z"}'),
        '{"token":"cccccccc-0000-0000-0000-000000000003","workerPid":12,"at":"2026-12-06T00:00:00Z"}'
    ) -join "`n")
    $unknownToken = [pscustomobject]@{ Name = 'chrome.exe'; ProcessId = 308; ParentProcessId = 99999998; CommandLine = 'chrome --autoapply-owner=dddddddd-0000-0000-0000-000000000004' }
    $legacyMarker = [pscustomobject]@{ Name = 'chrome.exe'; ProcessId = 309; ParentProcessId = 99999998; CommandLine = 'chrome --user-data-dir=C:\playwright-browsers\other' }
    $global:cimProcesses = @($markedOrphan, $protectedLive, $pidReuse, $rendererChild, $unrelatedHead, $personal, $deniedTarget, $nodeWorker, $unknownToken, $legacyMarker)
    $script:denyPid = 0
    $repoRoot2 = $repoRoot
    Stop-OrphanedAutomationBrowsers
    Assert ($script:killedPids.Count -eq 1 -and $script:killedPids[0] -eq 301) "Only the marked orphan (301) may be targeted; got: $($script:killedPids -join ',')"
    Assert (-not ($script:killedPids -contains 302)) 'Live-worker token tree must be protected (active handoff)'
    Assert (-not ($script:killedPids -contains 303)) 'PID-reused owner must fail safe (protect)'
    Assert (-not ($script:killedPids -contains 304)) 'Renderer child of a live parent must never be directly targeted'
    Assert (-not ($script:killedPids -contains 305)) 'Unrelated headless Chrome must survive'
    Assert (-not ($script:killedPids -contains 306)) 'Personal default-profile Chrome must survive'
    Assert (-not ($script:killedPids -contains 307)) 'Unregistered Camoufox must survive'
    Assert (-not ($script:killedPids -contains 308)) 'Unknown token must survive'
    Assert (-not ($script:killedPids -contains 309)) 'Legacy path alone is not ownership'

    $global:cimProcesses = @()
    & $testSupervisor | Out-Null
    Assert ($global:launchedWorkers -eq 2) 'Dead worker must be relaunched before stop request'
    Assert (-not (Test-Path -LiteralPath (Join-Path $stateDir 'supervisor.lock'))) 'Supervisor must release its lock'
    $lastLog = Get-Content -LiteralPath (Join-Path $sandbox 'out/supervisor.log') -Tail 1
    $timestamp = [DateTimeOffset]::Parse(($lastLog -split '\]')[0].TrimStart('['))
    Assert ([Math]::Abs(([DateTimeOffset]::UtcNow - $timestamp).TotalSeconds) -lt 10) 'Log timestamp must be actual UTC'
    $global:launchedWorkers = 0
    & $testSupervisor | Out-Null
    Assert ($global:launchedWorkers -eq 0) 'Stop request must prevent worker launch'
    Write-Output 'Supervisor identity, dead-worker recovery, UTC and stop checks passed'
} finally {
    $resolvedSandbox = [System.IO.Path]::GetFullPath($sandbox)
    $resolvedTemp = $script:testTempRoot
    if (-not $resolvedSandbox.StartsWith($resolvedTemp, [StringComparison]::OrdinalIgnoreCase) -or -not ([System.IO.Path]::GetFileName($resolvedSandbox)).StartsWith('supervisor-test-')) { throw 'Unsafe test cleanup path' }
    Remove-Item -LiteralPath $resolvedSandbox -Recurse -Force
}
