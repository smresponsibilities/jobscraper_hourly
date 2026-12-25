# scripts/one-click-overnight.ps1
# Single-click launcher for unattended overnight Jobscraper-next + Cline Auto-Resume:
#   - Cleans queues/tabs/tmp/RAM & unparks newly fixable OTP + SmartRecruiters rows
#   - Ensures Windows Virtual Desktop #2 exists & moves background browsers there
#   - Launches Chrome CDP 9333 + ensures Cline host(s) & up to 2 Cline Auto-Resume watchers
#   - Starts persistent overnight-keepalive.ps1 supervisor
#   - With -SleepMode: moves Cline/watcher to Desktop #2 and switches to Desktop #2 so UIA + Chrome run full speed all night while Desktop #1 stays spotless!
#   - With -WithWrapper: removes/checks STOP flag note & runs submit-100.cjs concurrently only if STOP_AUTOAPPLY.flag is cleared.
param(
    [switch]$SleepMode,
    [switch]$WithWrapper
)

$ErrorActionPreference = 'SilentlyContinue'
$repoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $repoRoot

$nodeExe = (Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1)
if (-not $nodeExe) { $nodeExe = 'D:\nodejs\node.exe' }

Write-Host '[1/6] Cleaning queue polluters, stale tabs, tmp files, and checking RAM...' -ForegroundColor Cyan
& $nodeExe scratch/cu-cleanup.mjs --tabs --scratch --queue --ram --max-tabs 8

Write-Host '[2/6] Unparking fixable OTP, SmartRecruiters, and submit-recoverable rows...' -ForegroundColor Cyan
& $nodeExe scratch/cu-run-batch.mjs --unpark-fixable --unpark-sr --unpark-otp

Write-Host '[3/6] Creating Virtual Desktop #2 for decluttered background execution...' -ForegroundColor Cyan
$vdScript = Join-Path $PSScriptRoot 'virtual-desktop.ps1'
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $vdScript -EnsureSecondDesktop -StayOnFirst

Write-Host '[4/6] Ensuring Chrome CDP 9333 + Cline host...' -ForegroundColor Cyan
$chromeUp = $false
try {
    $r = Invoke-WebRequest -Uri 'http://127.0.0.1:9333/json/version' -TimeoutSec 2 -UseBasicParsing -ErrorAction Stop
    if ($r.StatusCode -eq 200) { $chromeUp = $true }
} catch {}
if (-not $chromeUp) {
    Start-Process -FilePath $nodeExe -ArgumentList @('scratch/cu-launch2.mjs') -WorkingDirectory $repoRoot -WindowStyle Hidden | Out-Null
    Start-Sleep -Seconds 2
}

$clineHost = Get-Process -Name 'cline-app','Code','Code - Insiders' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } | Select-Object -First 1
if (-not $clineHost) {
    $clineExe = @(
        'D:\Cline\cline-app.exe',
        "$env:LOCALAPPDATA\Programs\cline-app\Cline.exe",
        "$env:LOCALAPPDATA\Programs\Microsoft VS Code\Code.exe"
    ) | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    if ($clineExe) {
        Write-Host "  Launching Cline host: $clineExe" -ForegroundColor Gray
        Start-Process -FilePath $clineExe -ArgumentList @($repoRoot) -WorkingDirectory $repoRoot | Out-Null
        for ($w = 0; $w -lt 20; $w++) {
            Start-Sleep -Milliseconds 500
            $clineHost = Get-Process -Name 'cline-app','Code','Code - Insiders' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } | Select-Object -First 1
            if ($clineHost) { break }
        }
    } else {
        Write-Host '  Note: Open Cline Desktop or VS Code on D:\Jobscraper-next so Cline Auto-Resume can attach.' -ForegroundColor Yellow
    }
}
Get-CimInstance Win32_Process -Filter "Name='pythonw.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'cline_auto_continue\.py' -and $_.CommandLine -notmatch '--mode(?:=|\s+)chatgpt|chatgpt_dots_config' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
$ensureScript = Join-Path $PSScriptRoot 'ensure-cline-auto-resume.ps1'
if (Test-Path -LiteralPath $ensureScript) {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $ensureScript | Out-Null
}

Write-Host '[5/6] Moving automation windows to Virtual Desktop #2 & starting keepalive + watchers...' -ForegroundColor Cyan
if ($SleepMode) {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $vdScript -MoveAllOvernightWindows -SwitchToDesktop 2 | Out-Null
} else {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $vdScript -MoveAutomationBrowsers | Out-Null
}

# Remove any old stop file before launching keepalive
Remove-Item (Join-Path $repoRoot 'out\overnight-keepalive.stop') -Force -ErrorAction SilentlyContinue
$kaArgs = @('-NoProfile','-ExecutionPolicy','Bypass','-File',(Join-Path $PSScriptRoot 'overnight-keepalive.ps1'))
if ($WithWrapper) { $kaArgs += '-WithWrapper' }
Start-Process -FilePath 'powershell.exe' -ArgumentList $kaArgs -WorkingDirectory $repoRoot -WindowStyle Hidden | Out-Null

Start-Sleep -Seconds 2
Write-Host '[6/6] Ready:' -ForegroundColor Green
& $nodeExe scripts/goal-status.mjs
Write-Host 'Virtual Desktop tip: Win+Ctrl+Left returns to Desktop 1; Win+Ctrl+Right visits Automation Desktop 2.' -ForegroundColor Gray
Write-Host 'To stop keepalive later: New-Item D:\Jobscraper-next\out\overnight-keepalive.stop -ItemType File -Force' -ForegroundColor Gray
