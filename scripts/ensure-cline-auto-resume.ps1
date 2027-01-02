# Ensures up to 2 concurrent Cline Auto-Resume watchers (bound to Jobscraper-next) run when Cline/VS Code hosts are open.
if ((Test-Path -LiteralPath 'D:\Jobscraper-next\PAUSE_CLINE_AUTORESUME.flag') -or (Test-Path -LiteralPath 'D:\cline-auto-resume\PAUSE_CLINE_AUTORESUME.flag')) { exit 0 }
$clineDir = 'D:\cline-auto-resume'
$scriptPath = Join-Path $clineDir 'cline_auto_continue.py'
if (-not (Test-Path -LiteralPath $scriptPath)) { exit 0 }

$maxConcurrent = 2
$cfgPath = Join-Path $clineDir 'cline_auto_continue_config.json'
if (Test-Path -LiteralPath $cfgPath) {
    try {
        $cfg = Get-Content -LiteralPath $cfgPath -Raw | ConvertFrom-Json
        if ($cfg.max_concurrent_watchers -and [int]$cfg.max_concurrent_watchers -ge 1) {
            $maxConcurrent = [int]$cfg.max_concurrent_watchers
        }
    } catch {}
}

$running = @(Get-CimInstance Win32_Process -Filter "Name LIKE 'python%'" -ErrorAction SilentlyContinue | Where-Object {
    $_.CommandLine -match 'cline_auto_continue\.py' -and
    $_.CommandLine -notmatch '--night-guardian|--mode(?:=|\s+)chatgpt|chatgpt_dots_config'
})

$hosts = @(Get-Process -Name 'cline-app','Code','Code - Insiders' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero })
$headlessOk = $false
if ($cfg -and $cfg.headless_attach -and $cfg.workspace_dir -and (Test-Path -LiteralPath $cfg.workspace_dir)) {
    $cliCfg = if ($cfg.headless_cli_path) { [string]$cfg.headless_cli_path } else { 'D:\Cline\cline-cli.exe' }
    $headlessOk = (Test-Path -LiteralPath $cliCfg) -or [bool](Get-Command cline-cli.exe -ErrorAction SilentlyContinue)
}
if (-not $hosts.Count -and -not $headlessOk) { exit 0 }

$desired = if ($hosts.Count) { [Math]::Min($maxConcurrent, $hosts.Count) } else { 1 }
$needed = $desired - $running.Count
if ($needed -le 0) { exit 0 }

try {
    $os = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
    if (($os.FreePhysicalMemory / 1024) -lt 450) { exit 0 }
} catch {}

$pyw = Get-Command pythonw.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1
if (-not $pyw) { $pyw = 'C:\Python312\pythonw.exe' }
if (-not (Test-Path -LiteralPath $pyw)) { $pyw = 'pyw.exe' }

for ($i = 0; $i -lt $needed; $i++) {
    Start-Process -FilePath $pyw -ArgumentList @($scriptPath, '--autostart', '--project', 'Jobscraper-next') -WorkingDirectory $clineDir -WindowStyle Hidden | Out-Null
    Start-Sleep -Milliseconds 350
}
