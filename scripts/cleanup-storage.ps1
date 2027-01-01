# scripts/cleanup-storage.ps1
# Safe Windows cache, temp, stale build-artifact, and optional project node_modules reinstall utility.
# Default mode is DRY-RUN (deletes nothing). Pass -Apply to actually delete safe targets.
#
# Examples (Windows PowerShell 5.1):
#   powershell -NoProfile -ExecutionPolicy Bypass -File D:\Jobscraper-next\scripts\cleanup-storage.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File D:\Jobscraper-next\scripts\cleanup-storage.ps1 -Apply
#   powershell -NoProfile -ExecutionPolicy Bypass -File D:\Jobscraper-next\scripts\cleanup-storage.ps1 -Apply -Deep
#   powershell -NoProfile -ExecutionPolicy Bypass -File D:\Jobscraper-next\scripts\cleanup-storage.ps1 -Apply -Deep -ReinstallProject D:\Jobscraper-next\web
#   powershell -NoProfile -ExecutionPolicy Bypass -File D:\Jobscraper-next\scripts\cleanup-storage.ps1 -Apply -IncludePlaywright
param(
    [switch]$Apply,
    [switch]$Deep,
    [switch]$IncludePlaywright,
    [int]$TempAgeHours = 12,
    [int]$OutAgeDays = 3,
    [int]$ClineLogAgeDays = 2,
    [int]$CleanOldClineSessionsDays = 0,
    [string]$ReinstallProject = '',
    [switch]$SkipPkgCaches,
    [string]$RepoRoot = 'D:\Jobscraper-next'
)

$ErrorActionPreference = 'SilentlyContinue'

function Get-DriveSnapshot {
    $out = @{}
    foreach ($d in @('C', 'D')) {
        $drv = Get-PSDrive -Name $d -ErrorAction SilentlyContinue
        if ($drv) { $out[$d] = [math]::Round($drv.Free / 1GB, 2) }
    }
    return $out
}

function Get-ApproxDirSizeMB([string]$Path, [int]$MaxEntries = 2000) {
    if (-not (Test-Path -LiteralPath $Path)) { return @{ MB = 0; Truncated = $false } }
    $bytes = [int64]0
    $count = 0
    $truncated = $false
    $stack = New-Object 'System.Collections.Generic.Stack[System.IO.DirectoryInfo]'
    try {
        $stack.Push([System.IO.DirectoryInfo]::new($Path))
    } catch {
        return @{ MB = 0; Truncated = $false }
    }
    while ($stack.Count -gt 0) {
        $cur = $stack.Pop()
        $entries = $null
        try {
            $entries = $cur.EnumerateFileSystemInfos()
        } catch {
            continue
        }
        foreach ($entry in $entries) {
            $count++
            if ($count -gt $MaxEntries) {
                $truncated = $true
                break
            }
            try {
                if (($entry.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { continue }
                if ($entry -is [System.IO.DirectoryInfo]) {
                    $stack.Push($entry)
                } else {
                    $bytes += $entry.Length
                }
            } catch {}
        }
        if ($truncated) { break }
    }
    return @{ MB = [math]::Round($bytes / 1MB, 1); Truncated = $truncated }
}

function Format-TargetSize([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return 'missing' }
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    if (-not $item) { return 'missing' }
    if (-not $item.PSIsContainer) { return "$([math]::Round($item.Length / 1MB, 1)) MB" }
    $s = Get-ApproxDirSizeMB -Path $Path
    if ($s.Truncated) { return "$($s.MB)+ MB" }
    return "$($s.MB) MB"
}

function Remove-SafeTarget([string]$Label, [string]$Path, [double]$OlderThanHours = 0) {
    if (-not (Test-Path -LiteralPath $Path)) { return }
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    if (-not $item) { return }
    if ($OlderThanHours -gt 0) {
        $cutoff = (Get-Date).AddHours(-$OlderThanHours)
        if ($item.LastWriteTime -gt $cutoff) { return }
    }
    $sz = Format-TargetSize $Path
    if (-not $Apply) {
        Write-Host ("[DRY-RUN] {0,-42} {1,12}  {2}" -f $Label, $sz, $Path) -ForegroundColor Gray
        return
    }
    try {
        Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction SilentlyContinue
        $left = Test-Path -LiteralPath $Path
        $tag = if ($left) { '[PARTIAL]' } else { '[DELETED]' }
        $color = if ($left) { 'Yellow' } else { 'Green' }
        Write-Host ("{0} {1,-42} {2,12}  {3}" -f $tag, $Label, $sz, $Path) -ForegroundColor $color
    } catch {
        Write-Host ("[SKIPPED] {0,-42} {1,12}  {2}" -f $Label, $sz, $Path) -ForegroundColor DarkYellow
    }
}

function Clear-SafeChildren([string]$Label, [string]$DirPath, [double]$OlderThanHours = 0) {
    if (-not (Test-Path -LiteralPath $DirPath)) { return }
    $cutoff = (Get-Date).AddHours(-$OlderThanHours)
    $children = @(Get-ChildItem -LiteralPath $DirPath -Force -ErrorAction SilentlyContinue | Where-Object {
        $OlderThanHours -le 0 -or $_.LastWriteTime -le $cutoff
    })
    if ($children.Count -eq 0) { return }
    if (-not $Apply) {
        $sz = Format-TargetSize $DirPath
        Write-Host ("[DRY-RUN] {0,-42} {1,12}  ({2} items eligible in {3})" -f $Label, $sz, $children.Count, $DirPath) -ForegroundColor Gray
        return
    }
    $removed = 0
    $skipped = 0
    foreach ($c in $children) {
        try {
            Remove-Item -LiteralPath $c.FullName -Recurse -Force -ErrorAction SilentlyContinue
            if (Test-Path -LiteralPath $c.FullName) { $skipped++ } else { $removed++ }
        } catch {
            $skipped++
        }
    }
    Write-Host ("[CLEANED] {0,-42} removed={1} locked/skipped={2}  {3}" -f $Label, $removed, $skipped, $DirPath) -ForegroundColor Green
}

function Clear-BrowserCacheSubdirs([string]$Label, [string]$ProfileDir) {
    if (-not (Test-Path -LiteralPath $ProfileDir)) { return }
    $cacheLeafs = @(
        'Default\Cache',
        'Default\Code Cache',
        'Default\GPUCache',
        'Default\DawnCache',
        'Default\DawnWebGPUCache',
        'Default\Service Worker\CacheStorage',
        'Default\Service Worker\ScriptCache',
        'GPUPersistentCache\DawnGraphiteCache',
        'GPUPersistentCache\DawnWebGPUCache',
        'GrShaderCache',
        'ShaderCache',
        'Crashpad\reports'
    )
    foreach ($leaf in $cacheLeafs) {
        $p = Join-Path $ProfileDir $leaf
        if (Test-Path -LiteralPath $p) {
            Clear-SafeChildren -Label "$Label ($leaf)" -DirPath $p -OlderThanHours 0
        }
    }
}

function Invoke-ProjectReinstall([string]$ProjectPath) {
    if ([string]::IsNullOrWhiteSpace($ProjectPath)) { return }
    $resolved = ''
    try { $resolved = (Resolve-Path -LiteralPath $ProjectPath -ErrorAction Stop).ProviderPath } catch {}
    if (-not $resolved) {
        Write-Host "[ERROR] ReinstallProject path not found: $ProjectPath" -ForegroundColor Red
        return
    }
    # Safety rail: refuse drive roots and require package.json
    if ($resolved -match '^[A-Za-z]:\\?$') {
        Write-Host "[ERROR] Refusing to touch drive root: $resolved" -ForegroundColor Red
        return
    }
    $pkgJson = Join-Path $resolved 'package.json'
    if (-not (Test-Path -LiteralPath $pkgJson)) {
        Write-Host "[ERROR] No package.json in $resolved — refusing node_modules wipe." -ForegroundColor Red
        return
    }
    $nm = Join-Path $resolved 'node_modules'
    $usePnpm = (Test-Path -LiteralPath (Join-Path $resolved 'pnpm-lock.yaml')) -and (Get-Command pnpm -ErrorAction SilentlyContinue)
    $usePkgLock = Test-Path -LiteralPath (Join-Path $resolved 'package-lock.json')
    $installCmd = if ($usePnpm) { 'pnpm install --frozen-lockfile' } elseif ($usePkgLock) { 'npm ci --no-audit --no-fund' } else { 'npm install --no-audit --no-fund' }

    if (-not $Apply) {
        Write-Host ("[DRY-RUN] Reinstall node_modules in {0} ({1}) -> {2}" -f $resolved, (Format-TargetSize $nm), $installCmd) -ForegroundColor Cyan
        return
    }
    Write-Host "[REINSTALL] Wiping $nm and running: $installCmd" -ForegroundColor Cyan
    if (Test-Path -LiteralPath $nm) {
        Remove-Item -LiteralPath $nm -Recurse -Force -ErrorAction SilentlyContinue
    }
    Push-Location $resolved
    try {
        if ($usePnpm) {
            & pnpm install --frozen-lockfile
        } elseif ($usePkgLock) {
            & npm ci --no-audit --no-fund
        } else {
            & npm install --no-audit --no-fund
        }
        if ($LASTEXITCODE -eq 0) {
            Write-Host "[REINSTALL] OK: $resolved" -ForegroundColor Green
        } else {
            Write-Host "[REINSTALL] Failed (exit=$LASTEXITCODE) in $resolved — rerun manually if a process locked files." -ForegroundColor Red
        }
    } finally {
        Pop-Location
    }
}

$before = Get-DriveSnapshot
$modeText = if ($Apply) { if ($Deep) { 'APPLY + DEEP' } else { 'APPLY (SAFE)' } } else { 'DRY-RUN (preview only — pass -Apply to delete)' }
Write-Host "=== Storage Cleanup [$modeText] ===" -ForegroundColor Cyan
Write-Host ("Before free: C={0} GB | D={1} GB" -f $before['C'], $before['D']) -ForegroundColor White

$localApp = $env:LOCALAPPDATA
$homeDir = $env:USERPROFILE

# 1. Temp directories
if ($env:TEMP) { Clear-SafeChildren -Label "User TEMP (>${TempAgeHours}h)" -DirPath $env:TEMP -OlderThanHours $TempAgeHours }
Clear-SafeChildren -Label 'autoapply-tmp (>1h)' -DirPath 'D:\autoapply-tmp' -OlderThanHours 1

# 2. Browser caches ONLY (preserves logins, cookies, extensions, tabs, history)
Clear-BrowserCacheSubdirs -Label 'Edge Cache' -ProfileDir (Join-Path $localApp 'Microsoft\Edge\User Data')
Clear-BrowserCacheSubdirs -Label 'Chrome Cache' -ProfileDir (Join-Path $localApp 'Google\Chrome\User Data')
Clear-BrowserCacheSubdirs -Label 'CDP-9333 Cache' -ProfileDir 'D:\computerusemcp\manual-cu-profile'

# 3. Package manager caches
if (-not $SkipPkgCaches) {
    if ($Apply) {
        if (Get-Command npm -ErrorAction SilentlyContinue) {
            Write-Host '[CLEANING] npm cache clean --force' -ForegroundColor Cyan
            & npm cache clean --force 2>&1 | Out-Null
        }
        if (Get-Command pip -ErrorAction SilentlyContinue) {
            Write-Host '[CLEANING] pip cache purge' -ForegroundColor Cyan
            & pip cache purge 2>&1 | Out-Null
        }
        if (Get-Command pnpm -ErrorAction SilentlyContinue) {
            Write-Host '[CLEANING] pnpm store prune' -ForegroundColor Cyan
            & pnpm store prune 2>&1 | Out-Null
        }
    } else {
        Write-Host ("[DRY-RUN] {0,-42} {1,12}  npm/pip/pnpm caches" -f 'Package caches (npm/pip/pnpm)', (Format-TargetSize (Join-Path $localApp 'pip\Cache'))) -ForegroundColor Gray
        if (Test-Path -LiteralPath (Join-Path $localApp 'pnpm')) {
            Write-Host ("[DRY-RUN] {0,-42} {1,12}  {2}" -f 'pnpm store', (Format-TargetSize (Join-Path $localApp 'pnpm')), (Join-Path $localApp 'pnpm')) -ForegroundColor Gray
        }
    }
    Remove-SafeTarget -Label 'node-gyp cache' -Path (Join-Path $localApp 'node-gyp\Cache')
}

# 4. Jobscraper-next safe stale artifacts (NEVER touches portal-review DB, resumes, manual-cu receipts/ledger)
if (Test-Path -LiteralPath $RepoRoot) {
    $autoapplyDir = Join-Path $RepoRoot 'state\autoapply'
    if (Test-Path -LiteralPath $autoapplyDir) {
        $tmpRamFiles = @(Get-ChildItem -LiteralPath $autoapplyDir -Filter 'ram-health.json.*.tmp' -File -ErrorAction SilentlyContinue)
        foreach ($tf in $tmpRamFiles) {
            Remove-SafeTarget -Label 'stale ram-health tmp' -Path $tf.FullName -OlderThanHours 1
        }
        foreach ($prof in @(Get-ChildItem -LiteralPath $autoapplyDir -Directory -ErrorAction SilentlyContinue)) {
            if ($prof.Name -match '^test-profile') {
                Remove-SafeTarget -Label "stale $($prof.Name)" -Path $prof.FullName -OlderThanHours 1
            } elseif ($prof.Name -match '^(?:browser-profile|manual-cu-profile|sr-profile)') {
                Clear-BrowserCacheSubdirs -Label "autoapply $($prof.Name)" -ProfileDir $prof.FullName
            }
        }
        $portalDir = Join-Path $autoapplyDir 'portal-review'
        $runtimeResumesDir = Join-Path $autoapplyDir 'resumes\runtime'
        if (Test-Path -LiteralPath $runtimeResumesDir) {
            Clear-SafeChildren -Label 'resumes\runtime (>3d)' -DirPath $runtimeResumesDir -OlderThanHours 72
        }
        if (Test-Path -LiteralPath $portalDir) {
            foreach ($sub in @('applications', 'browsers', 'gen-dryrun', 'browser')) {
                $sp = Join-Path $portalDir $sub
                if (Test-Path -LiteralPath $sp) {
                    Clear-SafeChildren -Label "portal-review\$sub (>7d)" -DirPath $sp -OlderThanHours 168
                }
            }
            foreach ($d in @(Get-ChildItem -LiteralPath $portalDir -Directory -ErrorAction SilentlyContinue)) {
                if ($d.Name -match '^(?:test-|browser-profile-lane-)') {
                    Remove-SafeTarget -Label "portal-review\$($d.Name) (>7d)" -Path $d.FullName -OlderThanHours 168
                }
            }
            foreach ($snap in @(Get-ChildItem -LiteralPath $portalDir -Filter 'queue-snapshot*.sqlite' -File -ErrorAction SilentlyContinue)) {
                Remove-SafeTarget -Label "portal-review\$($snap.Name) (>2d)" -Path $snap.FullName -OlderThanHours 48
            }
        }
    }

    $outDir = Join-Path $RepoRoot 'out'
    if (Test-Path -LiteralPath $outDir) {
        $staleOutPattern = '^(?:.*-test-build|.*-safety-build|.*-build|checkbox-group-.*|combobox-.*|autoapply-screenshots|captcha-agent-shots|captcha-test-10|cfsolve-work-test|canary|canary-sessions|failures|lo-resume-profile|test-.*|prove-.*|preflight-test|required-audit-test|offline-runner-fixture)$'
        $preserveOut = @('manual-cu', 'captcha-solver-venv', 'captcha-solver-source', 'master-upgrade-bak', 'dist', 'headless-data', 'autoapply-research')
        $outCutoff = (Get-Date).AddDays(-$OutAgeDays)
        foreach ($d in @(Get-ChildItem -LiteralPath $outDir -Directory -ErrorAction SilentlyContinue)) {
            if ($preserveOut -contains $d.Name) { continue }
            if ($d.Name -match $staleOutPattern -and $d.LastWriteTime -le $outCutoff) {
                Remove-SafeTarget -Label "out\$($d.Name) (>${OutAgeDays}d)" -Path $d.FullName
            }
        }
        foreach ($snap in @(Get-ChildItem -LiteralPath $outDir -Filter 'queue-snap*.sqlite*' -File -ErrorAction SilentlyContinue)) {
            Remove-SafeTarget -Label "out\$($snap.Name) (>1d)" -Path $snap.FullName -OlderThanHours 24
        }
        # Stale per-row submit logs older than OutAgeDays
        $staleLogs = @(Get-ChildItem -LiteralPath $outDir -Filter 'submit100-row-*.log' -File -ErrorAction SilentlyContinue | Where-Object { $_.LastWriteTime -le $outCutoff })
        foreach ($lf in $staleLogs) {
            Remove-SafeTarget -Label 'stale submit100 row log' -Path $lf.FullName
        }
    }
}

# 5. Deep mode: Next.js build cache, selenium cache, .cline cache/checkpoint-scratch/old logs (never db/settings/locks)
if ($Deep) {
    Remove-SafeTarget -Label 'web\.next build cache' -Path (Join-Path $RepoRoot 'web\.next')
    Remove-SafeTarget -Label '.cache\selenium' -Path (Join-Path $homeDir '.cache\selenium')
    Clear-SafeChildren -Label '.cline\data\cache' -DirPath (Join-Path $homeDir '.cline\data\cache') -OlderThanHours 0
    Clear-SafeChildren -Label '.cline\data\checkpoint-scratch' -DirPath (Join-Path $homeDir '.cline\data\checkpoint-scratch') -OlderThanHours 24
    Clear-SafeChildren -Label ".cline\data\logs (>${ClineLogAgeDays}d)" -DirPath (Join-Path $homeDir '.cline\data\logs') -OlderThanHours ($ClineLogAgeDays * 24)
    if ($CleanOldClineSessionsDays -gt 0) {
        Clear-SafeChildren -Label ".cline\data\sessions (>${CleanOldClineSessionsDays}d)" -DirPath (Join-Path $homeDir '.cline\data\sessions') -OlderThanHours ($CleanOldClineSessionsDays * 24)
    }
}

# 6. Optional Playwright browser cache removal (user opt-in only)
if ($IncludePlaywright) {
    Remove-SafeTarget -Label 'ms-playwright browsers' -Path (Join-Path $localApp 'ms-playwright')
}

# 7. Optional clean node_modules wipe + reinstall for a chosen project
if (-not [string]::IsNullOrWhiteSpace($ReinstallProject)) {
    Invoke-ProjectReinstall -ProjectPath $ReinstallProject
}

$after = Get-DriveSnapshot
$dc = [math]::Round(($after['C'] - $before['C']) * 1024, 0)
$dd = [math]::Round(($after['D'] - $before['D']) * 1024, 0)
Write-Host ("After free:  C={0} GB ({1:+#;-#;0} MB) | D={2} GB ({3:+#;-#;0} MB)" -f $after['C'], $dc, $after['D'], $dd) -ForegroundColor White
if (-not $Apply) {
    Write-Host 'Dry-run complete. Nothing was deleted. Re-run with -Apply (and optionally -Deep or -ReinstallProject <path>).' -ForegroundColor Cyan
}
