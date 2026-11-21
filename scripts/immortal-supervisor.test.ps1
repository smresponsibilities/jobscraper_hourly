$ErrorActionPreference = 'Stop'
$sourcePath = Join-Path $PSScriptRoot 'immortal-supervisor.ps1'
$tokens = $null
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($sourcePath, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw $parseErrors[0].Message }

function Assert($condition, $message) { if (-not $condition) { throw $message } }
foreach ($name in @('Test-ProjectScriptProcess', 'Get-AutoApplyWorker', 'Set-EmergencyLaneClamp', 'Sync-SleepModeAndExecutionState', 'Get-CalibratedLanesForLaunch')) {
    $definition = $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)[0]
    Invoke-Expression $definition.Extent.Text
}

$sandbox = Join-Path ([System.IO.Path]::GetTempPath()) ('supervisor-test-' + [Guid]::NewGuid().ToString('N'))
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
    $resolvedTemp = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath())
    if (-not $resolvedSandbox.StartsWith($resolvedTemp, [StringComparison]::OrdinalIgnoreCase) -or -not ([System.IO.Path]::GetFileName($resolvedSandbox)).StartsWith('supervisor-test-')) { throw 'Unsafe test cleanup path' }
    Remove-Item -LiteralPath $resolvedSandbox -Recurse -Force
}
