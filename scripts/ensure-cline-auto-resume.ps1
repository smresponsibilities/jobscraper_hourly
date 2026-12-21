# Ensures up to 2 concurrent Cline Auto-Resume watchers (bound to Jobscraper-next) run when Cline/VS Code hosts are open.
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
    $_.CommandLine -match 'cline_auto_continue\.py'
})

$hosts = @(Get-Process -Name 'cline-app','Code','Code - Insiders' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero })
if (-not $hosts.Count) { exit 0 }

$desired = [Math]::Min($maxConcurrent, $hosts.Count)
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
