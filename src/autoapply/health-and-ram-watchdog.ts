// src/autoapply/health-and-ram-watchdog.ts
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { readJobRunHistory } from './run-history.js';
import { assessSystemMemoryPressure, isSafeToReapChromeCommandLine } from './memory-guard.js';
import { liveOwnerTokens, selectOwnedOrphans, OWNER_TOKEN_REGISTRY_PATH } from './owner-token.js';
import { registerMemoryConsumer, releaseMemoryConsumer, summarizeSharedMemoryBudget, DEFAULT_RAM_CONSUMERS_PATH } from './shared-memory-budget.js';

const execFileAsync = promisify(execFile);

export interface SystemRamAndHealthSnapshot {
  timestamp: string;
  totalRamGb: number;
  freeRamGb: number;
  usedRamPct: number;
  chromeProcessCount: number;
  chromeWorkingSetMb: number;
  recommendedLaneCount: number;
  zombiesReapedLastSweep: number;
  zombiesReapedTotal: number;
  healthStatus: 'OPTIMAL_SCALE_UP' | 'NORMAL' | 'THROTTLE_DOWN_LOW_RAM' | 'CRITICAL_RAM_RECOVERY';
}

export const ActiveBrowserRegistry = new Set<number>();
export const ActiveJobRegistry = new Set<string>();

/**
 * GEN-436: Returns true ONLY for chrome.exe processes that belong to our automation profiles.
 * Personal Chrome (--profile-directory="Default" or "Profile N") must NEVER be killed.
 */
export function isAutomationChromeCommandLine(cmdLine: string): boolean {
  return isSafeToReapChromeCommandLine(cmdLine);
}

export function registerActiveBrowserPid(pid: number): void {
  if (typeof pid === 'number' && pid > 0) {
    ActiveBrowserRegistry.add(pid);
  }
}

export function unregisterActiveBrowserPid(pid: number): void {
  ActiveBrowserRegistry.delete(pid);
}

export function identifyOrphanedChromePids(
  runningProcesses: Array<{ pid: number; ageSeconds: number }>,
  maxAgeSeconds = 180
): number[] {
  return runningProcesses
    .filter((p) => p.ageSeconds > maxAgeSeconds && !ActiveBrowserRegistry.has(p.pid))
    .map((p) => p.pid);
}

let totalZombiesReaped = 0;
let lastChromeSample = { remainingChromeCount: 0, chromeWorkingSetMb: 0 };
let lastAsyncReapSweepMs = 0;

export function hasJobsInFlight(): boolean {
  if (ActiveJobRegistry.size > 0) return true;
  try {
    const journalPath = path.resolve('state/autoapply/portal-review/in-flight-checkpoint.json');
    if (fs.existsSync(journalPath)) {
      const data = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
      if (typeof data === 'object' && data !== null && Object.keys(data).length > 0) {
        return true;
      }
    }
  } catch { return true; }
  return ActiveBrowserRegistry.size > 0;
}

/**
 * Queries Windows chrome.exe processes and kills any chrome.exe older than maxAgeSeconds not in ActiveBrowserRegistry.
 * Cleanup remains bounded to this worker and never overrides an active job.
 */
export interface ChromeProcessSnapshot {
  pid: number; parentPid: number; commandLine: string; ageSeconds: number; workingSetMb: number;
}

/** Only this worker's descendants can be reaped, never another worker's Chrome. */
export function selectOwnedChromeForReaping(processes: ChromeProcessSnapshot[], ownerPid: number, maxAgeSeconds: number): number[] {
  const descendants = new Set([ownerPid]);
  for (let changed = true; changed;) {
    changed = false;
    for (const proc of processes) {
      if (descendants.has(proc.parentPid) && !descendants.has(proc.pid)) { descendants.add(proc.pid); changed = true; }
    }
  }
  const protectedPids = new Set(ActiveBrowserRegistry);
  for (let changed = true; changed;) {
    changed = false;
    for (const proc of processes) {
      if (protectedPids.has(proc.parentPid) && !protectedPids.has(proc.pid)) { protectedPids.add(proc.pid); changed = true; }
      if (protectedPids.has(proc.pid) && !protectedPids.has(proc.parentPid)) { protectedPids.add(proc.parentPid); changed = true; }
    }
  }
  return processes.filter(proc => descendants.has(proc.pid) && !protectedPids.has(proc.pid) &&
    isAutomationChromeCommandLine(proc.commandLine) && proc.ageSeconds > maxAgeSeconds).map(proc => proc.pid);
}

/**
 * Asynchronously samples Chrome processes without blocking the Node event loop.
 */
export async function sampleChromeProcessesAsync(): Promise<{ remainingChromeCount: number; chromeWorkingSetMb: number }> {
  if (process.platform !== 'win32') return { remainingChromeCount: 0, chromeWorkingSetMb: 0 };
  try {
    const { stdout } = await execFileAsync('tasklist', ['/FI', 'IMAGENAME eq chrome.exe', '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
    const lines = stdout.trim().split(/\r?\n/).filter(line => line.includes('chrome.exe'));
    let workingSetMb = 0;
    for (const line of lines) {
      const match = line.match(/"([0-9,]+)\s*K"/);
      if (match?.[1]) {
        workingSetMb += parseInt(match[1].replace(/,/g, ''), 10) / 1024;
      }
    }
    lastChromeSample = { remainingChromeCount: lines.length, chromeWorkingSetMb: workingSetMb };
    return lastChromeSample;
  } catch {
    return lastChromeSample;
  }
}

export function sampleChromeProcessesSync(): { remainingChromeCount: number; chromeWorkingSetMb: number } {
  if (process.platform !== 'win32') return { remainingChromeCount: 0, chromeWorkingSetMb: 0 };
  try {
    const stdout = execFileSync('tasklist', ['/FI', 'IMAGENAME eq chrome.exe', '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
    });
    const lines = stdout.trim().split(/\r?\n/).filter((line: string) => line.includes('chrome.exe'));
    let workingSetMb = 0;
    for (const line of lines) {
      const match = line.match(/"([0-9,]+)\s*K"/);
      if (match?.[1]) {
        workingSetMb += parseInt(match[1].replace(/,/g, ''), 10) / 1024;
      }
    }
    lastChromeSample = { remainingChromeCount: lines.length, chromeWorkingSetMb: workingSetMb };
    return lastChromeSample;
  } catch {
    return lastChromeSample;
  }
}

/**
 * Asynchronously queries Windows chrome.exe processes and kills zombies older than maxAgeSeconds.
 * Uses non-blocking child processes (execFile/spawn) to prevent event-loop latency spikes.
 */
export async function reapZombieChromeProcessesAsync(
  maxAgeSeconds = 180,
  forceKillAll = false
): Promise<{ remainingChromeCount: number; chromeWorkingSetMb: number; reapedCount: number }> {
  const empty = { remainingChromeCount: 0, chromeWorkingSetMb: 0, reapedCount: 0 };
  if (process.platform !== 'win32') return empty;
  const jobsInFlight = hasJobsInFlight();
  if (jobsInFlight) {
    const sample = await sampleChromeProcessesAsync();
    return { ...sample, reapedCount: 0 };
  }
  try {
    const script = `$now = Get-Date; @(Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe'" | ForEach-Object { [pscustomobject]@{ pid=[int]$_.ProcessId; parentPid=[int]$_.ParentProcessId; commandLine=[string]$_.CommandLine; ageSeconds=($now - $_.CreationDate).TotalSeconds; workingSetMb=[double]$_.WorkingSetSize / 1MB } }) | ConvertTo-Json -Compress`;
    const wrapped = `$ProgressPreference = 'SilentlyContinue'; ${script}`;
    const { stdout: raw } = await execFileAsync('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(wrapped, 'utf16le').toString('base64')], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
    });
    const data = raw.trim() ? JSON.parse(raw) : [];
    const processes: ChromeProcessSnapshot[] = Array.isArray(data) ? data : [data];
    const reaped = new Set<number>();
    for (const pid of selectOwnedChromeForReaping(processes, process.pid, forceKillAll ? 0 : maxAgeSeconds)) {
      try {
        await execFileAsync('taskkill', ['/F', '/T', '/PID', String(pid)], { windowsHide: true, timeout: 6000 });
        reaped.add(pid);
      } catch (err) {
        console.warn(`[RAM] taskkill failed for pid ${pid}:`, err instanceof Error ? err.message : String(err));
      }
    }
    totalZombiesReaped += reaped.size;
    const remaining = processes.filter(proc => !reaped.has(proc.pid));
    lastChromeSample = { remainingChromeCount: remaining.length, chromeWorkingSetMb: remaining.reduce((sum, proc) => sum + proc.workingSetMb, 0) };
    return { ...lastChromeSample, reapedCount: reaped.size };
  } catch {
    return { ...lastChromeSample, reapedCount: 0 };
  }
}

export function reapZombieChromeProcesses(maxAgeSeconds = 180, forceKillAll = false): {
  remainingChromeCount: number; chromeWorkingSetMb: number; reapedCount: number;
} {
  const empty = { remainingChromeCount: 0, chromeWorkingSetMb: 0, reapedCount: 0 };
  if (process.platform !== 'win32') return empty;
  const jobsInFlight = hasJobsInFlight();
  if (jobsInFlight) {
    if (lastChromeSample.remainingChromeCount === 0) {
      sampleChromeProcessesSync();
    }
    return { ...lastChromeSample, reapedCount: 0 };
  }
  // Schedule async sweep without blocking the event loop
  void reapZombieChromeProcessesAsync(maxAgeSeconds, forceKillAll).catch((err) => {
    console.warn('[RAM] Async chrome reaper error:', err instanceof Error ? err.message : String(err));
  });
  if (lastChromeSample.remainingChromeCount === 0) {
    sampleChromeProcessesSync();
  }
  return { ...lastChromeSample, reapedCount: 0 };
}

export interface DeadParentBrowserCandidate {
  pid: number;
  parentPid: number;
  name: string;
  commandLine: string;
}

/**
 * TKT-801: Pure selector for orphaned automation browsers (chrome.exe, firefox.exe,
 * camoufox.exe) whose parent PID no longer exists. Never touches live-parent trees
 * or personal Chrome windows.
 */
export function selectDeadParentAutomationPids(
  processes: DeadParentBrowserCandidate[],
  livePids: Set<number>,
  protectedPids: Set<number> = ActiveBrowserRegistry,
  liveTokens: Set<string> = new Set<string>()
): number[] {
  // T5: delegate to the owner-token selector. Token-bearing browsers are only
  // reaped when their owning worker is dead; live-token trees are protected.
  const candidates = processes.map(proc => ({ pid: proc.pid, parentPid: proc.parentPid, name: proc.name, commandLine: proc.commandLine }));
  const decision = selectOwnedOrphans(candidates, livePids, liveTokens);
  return decision.reapable.filter(pid => !protectedPids.has(pid));
}

/**
 * Asynchronously kills automation Chrome/Firefox/Camoufox trees whose owning parent is gone.
 */
export async function reapOrphanedAutomationBrowsersAsync(repoRoot = process.cwd()): Promise<number> {
  if (process.platform !== 'win32') return 0;
  try {
    const script = `$all = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CommandLine); $liveIds = @($all | ForEach-Object { [int]$_.ProcessId }); $targets = @($all | Where-Object { $_.Name -in @('chrome.exe','firefox.exe','camoufox.exe') } | ForEach-Object { [pscustomobject]@{ pid=[int]$_.ProcessId; parentPid=[int]$_.ParentProcessId; name=[string]$_.Name; commandLine=[string]$_.CommandLine } }); [pscustomobject]@{ liveIds = $liveIds; targets = $targets } | ConvertTo-Json -Compress -Depth 4`;
    const wrapped = `$ProgressPreference = 'SilentlyContinue'; ${script}`;
    const { stdout: raw } = await execFileAsync('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(wrapped, 'utf16le').toString('base64')], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
    });
    const parsed = raw.trim() ? JSON.parse(raw) as { liveIds?: number[]; targets?: DeadParentBrowserCandidate[] } : {};
    const livePids = new Set<number>(Array.isArray(parsed.liveIds) ? parsed.liveIds : []);
    const candidates = Array.isArray(parsed.targets) ? parsed.targets : [];
    // T5: a live worker's owner token protects its browser tree from reaping.
    const liveTokens = liveOwnerTokens(OWNER_TOKEN_REGISTRY_PATH, pid => {
      try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code !== 'ESRCH'; }
    });
    const deadParentPids = selectDeadParentAutomationPids(candidates, livePids, ActiveBrowserRegistry, liveTokens);

    // Also include older unowned repo-profile chrome processes when no jobs are in flight
    const normalize = (value: string) => value.replace(/\\/g, '/').toLowerCase();
    const root = normalize(repoRoot);
    const toKill = new Set<number>(deadParentPids);
    if (!hasJobsInFlight()) {
      for (const proc of candidates) {
        if (proc.name.toLowerCase() !== 'chrome.exe') continue;
        const commandLine = normalize(proc.commandLine || '');
        if (!commandLine.includes('--user-data-dir=')) continue;
        const ownedProfile = commandLine.includes(`${root}/out/test-temp/`) || commandLine.includes(`${root}/state/autoapply/`);
        if (ownedProfile && !ActiveBrowserRegistry.has(proc.pid)) {
          toKill.add(proc.pid);
        }
      }
    }

    let reaped = 0;
    for (const pid of toKill) {
      try {
        await execFileAsync('taskkill', ['/F', '/T', '/PID', String(pid)], { windowsHide: true, timeout: 6000 });
        reaped++;
      } catch (err) {
        console.warn(`[WATCHDOG] taskkill failed for pid=${pid}:`, err instanceof Error ? err.message : String(err));
      }
    }
    if (reaped > 0) console.warn(`[WATCHDOG] Reaped ${reaped} orphaned automation browser process(es)`);
    return reaped;
  } catch (err) {
    console.warn('[WATCHDOG] reapOrphanedAutomationBrowsersAsync error:', err instanceof Error ? err.message : String(err));
    return 0;
  }
}

export function reapOrphanedAutomationBrowsers(repoRoot = process.cwd()): number {
  if (process.platform !== 'win32') return 0;
  void reapOrphanedAutomationBrowsersAsync(repoRoot).catch((err) => {
    console.warn('[WATCHDOG] reapOrphanedAutomationBrowsers failed:', err instanceof Error ? err.message : String(err));
  });
  return 0;
}

export async function scrubBrowserCachesAndTempDirsAsync(): Promise<number> {
  if (hasJobsInFlight()) return 0;
  let cleaned = 0;
  const bases = ['state/autoapply', 'data'];
  for (const base of bases) {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(base, { withFileTypes: true });
    } catch {
      continue;
    }
    let baseReal = '';
    try {
      baseReal = await fs.promises.realpath(base);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith('browser-profile-lane')) continue;
      const profDir = path.join(base, entry.name);
      for (const sub of ['Default/Code Cache', 'Default/GPUCache', 'Default/Cache', 'GrShaderCache', 'ShaderCache']) {
        const target = path.join(profDir, sub);
        try {
          const targetReal = await fs.promises.realpath(target);
          const relative = path.relative(baseReal, targetReal);
          if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
          await fs.promises.rm(target, { recursive: true, force: true });
          cleaned++;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code && code !== 'ENOENT') {
            console.warn(`[RAM] Async cache clean failed for ${target}:`, err instanceof Error ? err.message : String(err));
          }
        }
      }
    }
  }
  const tmpRoot = process.env.AUTOAPPLY_TMP_DIR || 'D:\\autoapply-tmp';
  if (fs.existsSync(tmpRoot)) {
    const cutoff = Date.now() - 3600_000;
    try {
      for (const entry of await fs.promises.readdir(tmpRoot, { withFileTypes: true })) {
        const p = path.join(tmpRoot, entry.name);
        try {
          const st = await fs.promises.stat(p);
          if (st.mtimeMs < cutoff) {
            await fs.promises.rm(p, { recursive: true, force: true });
            cleaned++;
          }
        } catch {}
      }
    } catch {}
  }
  return cleaned;
}

/**
 * Scrubs Chromium profile caches and stale temp folders to free disk & memory-mapped cache files
 */
export function scrubBrowserCachesAndTempDirs(): number {
  if (hasJobsInFlight()) return 0;
  let cleaned = 0;
  const bases = ['state/autoapply', 'data'];
  for (const base of bases) {
    if (!fs.existsSync(base)) continue;
    try {
      for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith('browser-profile-lane')) continue;
        const profDir = path.join(base, entry.name);
        for (const sub of ['Default/Code Cache', 'Default/GPUCache', 'Default/Cache', 'GrShaderCache', 'ShaderCache']) {
          const target = path.join(profDir, sub);
          if (fs.existsSync(target)) {
            try {
              const relative = path.relative(fs.realpathSync(base), fs.realpathSync(target));
              if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
              fs.rmSync(target, { recursive: true, force: true });
              cleaned++;
            } catch (err) {
              if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
                console.warn(`[RAM] Cache clean failed for ${target}:`, err instanceof Error ? err.message : String(err));
              }
            }
          }
        }
      }
    } catch (err) {
      console.warn(`[RAM] Cache directory scan failed for ${base}:`, err instanceof Error ? err.message : String(err));
    }
  }

  const tmpRoot = process.env.AUTOAPPLY_TMP_DIR || 'D:\\autoapply-tmp';
  if (fs.existsSync(tmpRoot)) {
    const cutoff = Date.now() - 3600_000;
    try {
      for (const entry of fs.readdirSync(tmpRoot, { withFileTypes: true })) {
        const p = path.join(tmpRoot, entry.name);
        try {
          const st = fs.statSync(p);
          if (st.mtimeMs < cutoff) {
            fs.rmSync(p, { recursive: true, force: true });
            cleaned++;
          }
        } catch {}
      }
    } catch {}
  }

  try {
    if (typeof (global as any).gc === 'function') {
      (global as any).gc();
    }
  } catch (err) {
    console.warn('[RAM] GC invocation failed:', err instanceof Error ? err.message : String(err));
  }

  return cleaned;
}

export function isSleepModeEnabled(repoRoot = process.cwd()): boolean {
  try {
    const sleepModePath = path.resolve(repoRoot, 'state/autoapply/sleep-mode.json');
    if (fs.existsSync(sleepModePath)) {
      const data = JSON.parse(fs.readFileSync(sleepModePath, 'utf8'));
      return data?.enabled === true;
    }
  } catch (err) {
    console.warn('[RAM] Failed reading sleep-mode.json:', err instanceof Error ? err.message : String(err));
  }
  return false;
}

let lastLoggedRamHealth: SystemRamAndHealthSnapshot['healthStatus'] | null = null;

export function computeRecommendedLanes(
  freeRamGb: number,
  usedRamPct = 0,
  remainingChromeCount = 0,
  sleepModeOverride?: boolean
): {
  recommendedLaneCount: number;
  healthStatus: SystemRamAndHealthSnapshot['healthStatus'];
} {
  const isSleep = sleepModeOverride ?? isSleepModeEnabled();

  // Free RAM < 0.8 GB: Clamp to 1 lane, invoke GC
  if (freeRamGb < 0.8) {
    if (typeof (global as any).gc === 'function') {
      try {
        (global as any).gc();
      } catch (err) {
        console.warn('[RAM] Low-RAM GC invocation failed:', err instanceof Error ? err.message : String(err));
      }
    }
  }

  // Daytime (sleepMode=false) -> strict 1 lane
  if (!isSleep) {
    const isCritical = freeRamGb < 0.8 || usedRamPct >= 95;
    return {
      recommendedLaneCount: 1,
      healthStatus: isCritical ? 'CRITICAL_RAM_RECOVERY' : 'NORMAL',
    };
  }

  // Overnight sleep mode (sleepMode=true) calibrated for 7.36 GB host:
  // - FreeRAM < 1.8 GB -> 1 lane
  // - 1.8 GB – 3.5 GB -> 2 lanes
  // - > 3.5 GB -> 3 lanes (hard cap = 3; never 4 on 8 GB RAM!)
  // - Emergency floor: If FreeRAM < 0.8 GB, drop to 1 lane & reap idle browsers immediately.
  let recommendedLaneCount = 1;
  let healthStatus: SystemRamAndHealthSnapshot['healthStatus'] = 'NORMAL';

  if (freeRamGb < 0.8 || usedRamPct >= 95) {
    recommendedLaneCount = 1;
    healthStatus = 'CRITICAL_RAM_RECOVERY';
    if (lastLoggedRamHealth !== 'CRITICAL_RAM_RECOVERY') {
      console.warn('[WATCHDOG] CRITICAL_RAM_RECOVERY: Clamped to 1 lane under critical memory pressure');
    }
  } else if (freeRamGb < 1.8 || usedRamPct >= 90 || remainingChromeCount > 30) {
    recommendedLaneCount = 1;
    healthStatus = 'THROTTLE_DOWN_LOW_RAM';
  } else if (freeRamGb <= 3.5) {
    recommendedLaneCount = 2;
    healthStatus = 'NORMAL';
  } else {
    // > 3.5 GB -> 3 lanes (hard cap = 3; never 4 on 8 GB RAM!)
    recommendedLaneCount = 3;
    healthStatus = 'OPTIMAL_SCALE_UP';
  }
  lastLoggedRamHealth = healthStatus;

  return { recommendedLaneCount, healthStatus };
}

/**
 * Adaptive RAM Usage Increaser / Decreaser & Health Evaluator (Synchronous / Fast, Non-Blocking)
 */
export function evaluateSystemHealthAndAdaptiveLanes(runReaper = true): SystemRamAndHealthSnapshot {
  const totalBytes = os.totalmem();
  let freeBytes = os.freemem();
  const totalRamGb = Number((totalBytes / 1073741824).toFixed(2));
  let freeRamGb = Number((freeBytes / 1073741824).toFixed(2));
  let usedRamPct = Number((((totalBytes - freeBytes) / totalBytes) * 100).toFixed(1));

  const critical = freeRamGb < 0.8 || usedRamPct >= 95;
  if (runReaper && freeRamGb < 1.2) {
    reapOrphanedAutomationBrowsers();
  }
  if (critical) {
    if (typeof (global as any).gc === 'function') {
      try {
        (global as any).gc();
      } catch (err) {
        console.warn('[RAM] Critical async GC failed:', err instanceof Error ? err.message : String(err));
      }
    }
  }

  // If RAM is tight (< 2.8 GB free or > 82% used), reap stale chrome processes > 140s old; otherwise > 200s old
  const maxChromeAgeSec = freeRamGb < 2.8 || usedRamPct > 82 ? 140 : 200;
  const reaperStats = runReaper
    ? reapZombieChromeProcesses(maxChromeAgeSec, critical)
    : { ...lastChromeSample, reapedCount: 0 };

  if (runReaper && !hasJobsInFlight() && (reaperStats.reapedCount > 0 || freeRamGb < 2.5)) {
    scrubBrowserCachesAndTempDirs();
    freeBytes = os.freemem();
    freeRamGb = Number((freeBytes / 1073741824).toFixed(2));
    usedRamPct = Number((((totalBytes - freeBytes) / totalBytes) * 100).toFixed(1));
  }

  const isSleep = isSleepModeEnabled();
  const adaptive = computeRecommendedLanes(
    freeRamGb,
    usedRamPct,
    reaperStats.remainingChromeCount,
    isSleep
  );
  const pressure = assessSystemMemoryPressure({ freeMemBytes: freeBytes });
  // Calibrated hard cap: daytime = strict 1 lane; overnight sleep mode = max 3 lanes (never 4 on 8GB host!)
  const maxCap = isSleep ? 3 : 1;
  const recommendedLaneCount = Math.min(adaptive.recommendedLaneCount, pressure.recommendedLaneCount, maxCap);
  const healthStatus = pressure.pressureLevel === 'CRITICAL' ? 'CRITICAL_RAM_RECOVERY' : pressure.pressureLevel === 'ELEVATED' ? 'THROTTLE_DOWN_LOW_RAM' : adaptive.healthStatus;

  const snapshot: SystemRamAndHealthSnapshot = {
    timestamp: new Date().toISOString(),
    totalRamGb,
    freeRamGb,
    usedRamPct,
    chromeProcessCount: reaperStats.remainingChromeCount,
    chromeWorkingSetMb: reaperStats.chromeWorkingSetMb,
    recommendedLaneCount,
    zombiesReapedLastSweep: reaperStats.reapedCount,
    zombiesReapedTotal: totalZombiesReaped,
    healthStatus,
  };

  try {
    const outPath = path.resolve('state/autoapply/ram-health.json');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(snapshot, null, 2));
  } catch (err) {
    console.warn('[RAM] Failed writing ram-health.json:', err instanceof Error ? err.message : String(err));
  }

  return snapshot;
}

let pendingAsyncReapedCount = 0;
let asyncSweepInFlight = false;

/**
 * Fully Asynchronous Adaptive RAM & Health Evaluator (Non-Blocking Child Process Telemetry)
 */
export async function evaluateSystemHealthAndAdaptiveLanesAsync(runReaper = true): Promise<SystemRamAndHealthSnapshot> {
  const totalBytes = os.totalmem();
  let freeBytes = os.freemem();
  const totalRamGb = Number((totalBytes / 1073741824).toFixed(2));
  let freeRamGb = Number((freeBytes / 1073741824).toFixed(2));
  let usedRamPct = Number((((totalBytes - freeBytes) / totalBytes) * 100).toFixed(1));

  const critical = freeRamGb < 0.8 || usedRamPct >= 95;
  const nowMs = Date.now();
  const sweepDue = runReaper && (nowMs - lastAsyncReapSweepMs >= 15_000);
  if (sweepDue) {
    lastAsyncReapSweepMs = nowMs;
  }

  const sample = await sampleChromeProcessesAsync();
  const consumedReaps = pendingAsyncReapedCount;
  pendingAsyncReapedCount = 0;
  const reaperStats = { ...sample, reapedCount: consumedReaps };

  if (sweepDue && !asyncSweepInFlight) {
    const maxChromeAgeSec = freeRamGb < 2.8 || usedRamPct > 82 ? 140 : 200;
    asyncSweepInFlight = true;
    const t = setTimeout(() => {
      void (async () => {
        try {
          const res = await reapZombieChromeProcessesAsync(critical ? 0 : maxChromeAgeSec, critical);
          let reapedTotal = res.reapedCount;
          if (freeRamGb < 1.2) {
            const orphanReaps = await reapOrphanedAutomationBrowsersAsync().catch(() => 0);
            totalZombiesReaped += orphanReaps;
            reapedTotal += orphanReaps;
          }
          if (reapedTotal > 0) {
            pendingAsyncReapedCount += reapedTotal;
            if (!hasJobsInFlight()) {
              await scrubBrowserCachesAndTempDirsAsync().catch(() => 0);
            }
            const outPath = path.resolve('state/autoapply/ram-health.json');
            if (fs.existsSync(outPath)) {
              try {
                const cur = JSON.parse(await fs.promises.readFile(outPath, 'utf8'));
                cur.zombiesReapedLastSweep = (Number(cur.zombiesReapedLastSweep) || 0) + reapedTotal;
                cur.zombiesReapedTotal = totalZombiesReaped;
                cur.chromeProcessCount = res.remainingChromeCount;
                cur.chromeWorkingSetMb = res.chromeWorkingSetMb;
                await fs.promises.writeFile(outPath, JSON.stringify(cur, null, 2));
              } catch {}
            }
          }
        } catch {} finally {
          asyncSweepInFlight = false;
        }
      })();
    }, 250);
    t.unref?.();
  }

  if (sweepDue && !hasJobsInFlight() && (reaperStats.reapedCount > 0 || freeRamGb < 2.5)) {
    await scrubBrowserCachesAndTempDirsAsync();
    freeBytes = os.freemem();
    freeRamGb = Number((freeBytes / 1073741824).toFixed(2));
    usedRamPct = Number((((totalBytes - freeBytes) / totalBytes) * 100).toFixed(1));
  }

  const isSleep = isSleepModeEnabled();
  const adaptive = computeRecommendedLanes(
    freeRamGb,
    usedRamPct,
    reaperStats.remainingChromeCount,
    isSleep
  );
  const pressure = assessSystemMemoryPressure({ freeMemBytes: freeBytes });
  const maxCap = isSleep ? 3 : 1;
  const recommendedLaneCount = Math.min(adaptive.recommendedLaneCount, pressure.recommendedLaneCount, maxCap);
  const healthStatus = pressure.pressureLevel === 'CRITICAL' ? 'CRITICAL_RAM_RECOVERY' : pressure.pressureLevel === 'ELEVATED' ? 'THROTTLE_DOWN_LOW_RAM' : adaptive.healthStatus;

  const snapshot: SystemRamAndHealthSnapshot = {
    timestamp: new Date().toISOString(),
    totalRamGb,
    freeRamGb,
    usedRamPct,
    chromeProcessCount: reaperStats.remainingChromeCount,
    chromeWorkingSetMb: reaperStats.chromeWorkingSetMb,
    recommendedLaneCount,
    zombiesReapedLastSweep: reaperStats.reapedCount,
    zombiesReapedTotal: totalZombiesReaped,
    healthStatus,
  };

  try {
    const outPath = path.resolve('state/autoapply/ram-health.json');
    await fs.promises.mkdir(path.dirname(outPath), { recursive: true });
    await fs.promises.writeFile(outPath, JSON.stringify(snapshot, null, 2));
  } catch (err) {
    console.warn('[RAM] Failed writing ram-health.json:', err instanceof Error ? err.message : String(err));
  }

  return snapshot;
}

export class ContinuousRamAndHealthWatchdog {
  private timer: NodeJS.Timeout | null = null;
  private latestSnapshot: SystemRamAndHealthSnapshot;
  // P8: this drain process registers its lane count in the shared budget so a
  // concurrently running gate cannot double-admit on the same RAM reading.
  private readonly sharedBudgetConsumerId = `drain-${process.pid}`;
  private lastSharedBudgetRegisterMs = 0;

  constructor(private readonly intervalMs = 45_000) {
    const totalBytes = os.totalmem();
    const freeBytes = os.freemem();
    const totalRamGb = Number((totalBytes / 1073741824).toFixed(2));
    const freeRamGb = Number((freeBytes / 1073741824).toFixed(2));
    const usedRamPct = Number((((totalBytes - freeBytes) / totalBytes) * 100).toFixed(1));
    const isSleep = isSleepModeEnabled();
    const adaptive = computeRecommendedLanes(freeRamGb, usedRamPct, lastChromeSample.remainingChromeCount, isSleep);
    const pressure = assessSystemMemoryPressure({ freeMemBytes: freeBytes });
    const recommendedLaneCount = Math.min(adaptive.recommendedLaneCount, pressure.recommendedLaneCount, isSleep ? 3 : 1);
    const healthStatus = pressure.pressureLevel === 'CRITICAL' ? 'CRITICAL_RAM_RECOVERY' : pressure.pressureLevel === 'ELEVATED' ? 'THROTTLE_DOWN_LOW_RAM' : adaptive.healthStatus;
    this.latestSnapshot = {
      timestamp: new Date().toISOString(),
      totalRamGb,
      freeRamGb,
      usedRamPct,
      chromeProcessCount: lastChromeSample.remainingChromeCount,
      chromeWorkingSetMb: lastChromeSample.chromeWorkingSetMb,
      recommendedLaneCount,
      zombiesReapedLastSweep: 0,
      zombiesReapedTotal: totalZombiesReaped,
      healthStatus,
    };
  }

  public start(): void {
    if (this.timer) return;
    this.timer = setInterval(async () => {
      try {
        this.latestSnapshot = await evaluateSystemHealthAndAdaptiveLanesAsync(true);
      } catch {
        this.latestSnapshot = evaluateSystemHealthAndAdaptiveLanes(false);
      }
    }, this.intervalMs);
    this.timer.unref?.();
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** P8: subtract other live consumers' lanes from this drain's own
   *  recommendation and register/renew this process (throttled to 1 write/min —
   *  getRecommendedLanes is called per lane-slot evaluation). */
  private applySharedBudget(lanes: number): number {
    try {
      const now = Date.now();
      if (now - this.lastSharedBudgetRegisterMs > 60_000) {
        registerMemoryConsumer(DEFAULT_RAM_CONSUMERS_PATH, this.sharedBudgetConsumerId, process.pid, lanes);
        this.lastSharedBudgetRegisterMs = now;
      }
      const summary = summarizeSharedMemoryBudget(DEFAULT_RAM_CONSUMERS_PATH, lanes, {
        registryPath: DEFAULT_RAM_CONSUMERS_PATH,
        isPidAlive: pid => {
          try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code !== 'ESRCH'; }
        },
        selfId: this.sharedBudgetConsumerId,
      });
      return Math.max(1, summary.admittedLanes);
    } catch {
      return lanes;
    }
  }

  public getRecommendedLanes(): number {
    const isSleep = isSleepModeEnabled();
    // Daytime (sleepMode=false) -> strict 1 lane
    if (!isSleep) {
      return this.applySharedBudget(1);
    }

    const rawOverride = process.env.AUTOAPPLY_LANES || process.env.LANES;
    if (rawOverride) {
      const parsed = parseInt(rawOverride, 10);
      if (Number.isInteger(parsed) && parsed > 0) return this.applySharedBudget(Math.min(parsed, 3, this.latestSnapshot.recommendedLaneCount));
    }
    for (const checkDir of ['state/autoapply/portal-review/lanes.json', 'state/autoapply/lanes.json']) {
      try {
        const lanesFile = path.resolve(checkDir);
        if (fs.existsSync(lanesFile)) {
          const data = JSON.parse(fs.readFileSync(lanesFile, 'utf8'));
          const fileLanes = Number(data?.lanes || data?.recommendedLaneCount);
          if (Number.isInteger(fileLanes) && fileLanes > 0) {
            return this.applySharedBudget(Math.min(fileLanes, 3, this.latestSnapshot.recommendedLaneCount));
          }
        }
      } catch (err) {
        console.warn('[RAM] Failed reading lanes.json:', err instanceof Error ? err.message : String(err));
      }
    }
    return this.applySharedBudget(Math.min(this.latestSnapshot.recommendedLaneCount, 3));
  }

  public getSnapshot(): SystemRamAndHealthSnapshot {
    return this.latestSnapshot;
  }

  /**
   * Call strictly between chunks when 0 lanes are active to guarantee 0 leaked chrome.exe processes!
   */
  public performInterChunkFullCleanup(): SystemRamAndHealthSnapshot {
    reapZombieChromeProcesses(0, true);
    scrubBrowserCachesAndTempDirs();
    this.latestSnapshot = evaluateSystemHealthAndAdaptiveLanes(false);
    return this.latestSnapshot;
  }

  /**
   * Asynchronously performs inter-chunk full cleanup without blocking the event loop.
   */
  public async performInterChunkFullCleanupAsync(): Promise<SystemRamAndHealthSnapshot> {
    await reapZombieChromeProcessesAsync(0, true);
    scrubBrowserCachesAndTempDirs();
    this.latestSnapshot = await evaluateSystemHealthAndAdaptiveLanesAsync(false);
    return this.latestSnapshot;
  }
}

export interface DoctorSelfHealReport {
  timestamp: string;
  appliedLast30m: number;
  processedLast30m: number;
  processedLast15m: number;
  topFailureReasons: Array<{ reason: string; count: number }>;
  actionsTaken: string[];
  permissiveModeEnabled: boolean;
  cooldownsReset: boolean;
  healed: boolean;
}

let latestDoctorReport: DoctorSelfHealReport | null = null;

export function getDoctorStatus(): DoctorSelfHealReport | null {
  return latestDoctorReport;
}

/** Diagnose a lack of confirmations without changing submission or retry policy. */
export function check30MinZeroFillDroughtAndAutoHeal(params?: {
  stateDir?: string; runHistoryPath?: string; queueDbPath?: string; nowMs?: number;
}): DoctorSelfHealReport {
  const now = params?.nowMs ?? Date.now();
  const stateDir = params?.stateDir || path.resolve('state/autoapply/portal-review');
  const historyPath = params?.runHistoryPath || path.join(stateDir, 'run-history.jsonl');
  const report: DoctorSelfHealReport = {
    timestamp: new Date(now).toISOString(), appliedLast30m: 0, processedLast30m: 0, processedLast15m: 0,
    topFailureReasons: [], actionsTaken: [], permissiveModeEnabled: false, cooldownsReset: false, healed: false,
  };
  const failures: Record<string, number> = {};
  for (const run of readJobRunHistory(2000, historyPath)) {
    const legacy = run as typeof run & { timestamp?: string; createdAt?: string };
    const time = Date.parse(run.finishedAt || legacy.timestamp || legacy.createdAt || '');
    if (!Number.isFinite(time) || time > now || time < now - 30 * 60_000) continue;
    report.processedLast30m++;
    if (time >= now - 15 * 60_000) report.processedLast15m++;
    if (run.status === 'applied' && run.receiptVerified === true) report.appliedLast30m++;
    else {
      const reason = String(run.reason || 'unspecified_failure').slice(0, 100);
      failures[reason] = (failures[reason] || 0) + 1;
    }
  }
  report.topFailureReasons = Object.entries(failures).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([reason, count]) => ({ reason, count }));
  // Empty history is idle/unknown, not evidence that a browser is hung.
  if (report.processedLast30m > 0 && report.appliedLast30m === 0) report.actionsTaken.push('review_failure_evidence_without_policy_changes');
  latestDoctorReport = report;
  return report;
}

if (process.argv[1] && (process.argv[1].endsWith('health-and-ram-watchdog.ts') || process.argv[1].endsWith('health-and-ram-watchdog.js'))) {
  console.log('System RAM & Health Watchdog Check:', evaluateSystemHealthAndAdaptiveLanes(true));
}
