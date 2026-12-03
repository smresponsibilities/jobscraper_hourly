import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB
export const DEFAULT_ARTIFACT_MAX_AGE_MS = 48 * 60 * 60 * 1000; // 48 hours

const SCOPED_SHARED_TMP_PREFIXES = ['playwright', 'patchright', 'rust_mozprofile', 'scoped_dir', 'camoufox'];

export interface StatFsLike {
  bavail: number;
  bsize: number;
}

export interface PruneTarget {
  dir: string;
  maxAgeMs?: number;
  /** When true, only prune entries matching known browser/temp prefixes (safe for shared OS %TEMP%). */
  scopedPrefixesOnly?: boolean;
}

export interface DiskGuardOptions {
  targetDirs?: string[];
  pruneTargets?: PruneTarget[];
  minFreeBytes?: number;
  nowMs?: number;
  statfsSyncFn?: (targetPath: string) => StatFsLike;
}

export interface DiskGuardResult {
  ok: boolean;
  minFreeBytes: number;
  freeBytesByPath: Record<string, number>;
  prunedPaths: string[];
  belowThresholdPaths: string[];
  errors: string[];
}

export function resolveConfiguredMinFreeBytes(): number {
  const rawGb = Number(process.env.DISK_GUARD_MIN_FREE_GB ?? '');
  if (Number.isFinite(rawGb) && rawGb > 0) {
    return Math.round(rawGb * 1024 * 1024 * 1024);
  }
  return DEFAULT_MIN_FREE_BYTES;
}

export function defaultPruneTargets(cwd = process.cwd()): PruneTarget[] {
  const tmpDir = os.tmpdir();
  const isDedicatedAutoapplyTmp = /autoapply-tmp/i.test(tmpDir);
  return [
    { dir: path.resolve(cwd, 'out/failures'), maxAgeMs: DEFAULT_ARTIFACT_MAX_AGE_MS, scopedPrefixesOnly: false },
    { dir: 'D:\\autoapply-tmp', maxAgeMs: DEFAULT_ARTIFACT_MAX_AGE_MS, scopedPrefixesOnly: false },
    { dir: tmpDir, maxAgeMs: DEFAULT_ARTIFACT_MAX_AGE_MS, scopedPrefixesOnly: !isDedicatedAutoapplyTmp },
  ];
}

export function pruneStaleArtifacts(targets: PruneTarget[], nowMs = Date.now()): { prunedPaths: string[]; errors: string[] } {
  const prunedPaths: string[] = [];
  const errors: string[] = [];
  const seenDirs = new Set<string>();

  for (const target of targets) {
    const resolvedDir = path.resolve(target.dir);
    if (seenDirs.has(resolvedDir)) continue;
    seenDirs.add(resolvedDir);
    if (!fs.existsSync(resolvedDir)) continue;

    const maxAgeMs = target.maxAgeMs ?? DEFAULT_ARTIFACT_MAX_AGE_MS;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(resolvedDir, { withFileTypes: true });
    } catch (err) {
      errors.push(`readdir failed for ${resolvedDir}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }

    for (const entry of entries) {
      const nameLower = entry.name.toLowerCase();
      if (target.scopedPrefixesOnly && !SCOPED_SHARED_TMP_PREFIXES.some((p) => nameLower.startsWith(p))) {
        continue;
      }
      const fullPath = path.join(resolvedDir, entry.name);
      try {
        const stat = fs.lstatSync(fullPath);
        if (nowMs - stat.mtimeMs < maxAgeMs) continue;
        fs.rmSync(fullPath, { recursive: true, force: true });
        prunedPaths.push(fullPath);
      } catch (err) {
        errors.push(`prune failed for ${fullPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return { prunedPaths, errors };
}

function measureFreeBytes(
  targetDirs: string[],
  statfsSyncFn: (targetPath: string) => StatFsLike,
  errors: string[]
): Record<string, number> {
  const out: Record<string, number> = {};
  const seen = new Set<string>();

  for (const rawDir of targetDirs) {
    const dir = path.resolve(rawDir);
    if (seen.has(dir)) continue;
    seen.add(dir);

    let probePath = dir;
    while (!fs.existsSync(probePath)) {
      const parent = path.dirname(probePath);
      if (parent === probePath) break;
      probePath = parent;
    }

    try {
      const stats = statfsSyncFn(probePath);
      out[dir] = Number(stats.bavail) * Number(stats.bsize);
    } catch (err) {
      errors.push(`statfs failed for ${dir}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return out;
}

/**
 * TKT-701: Prunes stale failure traces/temp dirs (>48h) and checks minimum
 * free disk threshold across active temp/workspace drives to avoid silent ENOSPC crashes.
 */
export function checkAndPruneDiskSpace(options: DiskGuardOptions = {}): DiskGuardResult {
  const minFreeBytes = options.minFreeBytes ?? resolveConfiguredMinFreeBytes();
  const statfsSyncFn = options.statfsSyncFn ?? ((p: string) => fs.statfsSync(p));
  const nowMs = options.nowMs ?? Date.now();
  const targetDirs = options.targetDirs ?? [process.cwd(), os.tmpdir()];
  const pruneTargets = options.pruneTargets ?? defaultPruneTargets();

  const pruneRes = pruneStaleArtifacts(pruneTargets, nowMs);
  const errors = [...pruneRes.errors];
  const freeBytesByPath = measureFreeBytes(targetDirs, statfsSyncFn, errors);

  const belowThresholdPaths = Object.entries(freeBytesByPath)
    .filter(([, bytes]) => bytes < minFreeBytes)
    .map(([dir]) => dir);

  return {
    ok: belowThresholdPaths.length === 0,
    minFreeBytes,
    freeBytesByPath,
    prunedPaths: pruneRes.prunedPaths,
    belowThresholdPaths,
    errors,
  };
}

export function assertSufficientDiskSpace(options: DiskGuardOptions = {}): DiskGuardResult {
  const result = checkAndPruneDiskSpace(options);
  if (!result.ok) {
    const details = result.belowThresholdPaths
      .map((dir) => `${dir} (${((result.freeBytesByPath[dir] ?? 0) / (1024 ** 3)).toFixed(2)} GB free)`)
      .join(', ');
    const minGb = (result.minFreeBytes / (1024 ** 3)).toFixed(2);
    throw new Error(`ENOSPC_GUARD: Insufficient disk space (< ${minGb} GB required): ${details}`);
  }
  return result;
}
