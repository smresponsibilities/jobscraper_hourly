import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';

export interface GateCooldown {
  fingerprint: string;
  reason: 'pool_starved' | 'no_progress' | 'memory_pressure';
  untilMs: number;
}

/** Actual spare lanes: zero is valid; a recommendation is not permission to overcommit. */
export function gateAdmission(freeBytes: number, machineLanes: number, otherLanes: number, requested: number): number {
  if (![freeBytes, machineLanes, otherLanes, requested].every(n => Number.isFinite(n) && n >= 0)) return 0;
  if (freeBytes < 1.4 * 1024 ** 3) return 0;
  return Math.max(0, Math.min(Math.floor(requested), Math.floor(machineLanes) - Math.ceil(otherLanes)));
}

export function poolFingerprint(ids: string[], ats: string[], target: number): string {
  return createHash('sha256').update(JSON.stringify([Array.from(new Set(ids)).sort(), [...ats].sort(), target])).digest('hex');
}

export function readGateCooldown(file: string, fingerprint: string, now = Date.now()): GateCooldown | undefined {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8')) as GateCooldown;
    if (value.fingerprint === fingerprint && ['pool_starved', 'no_progress', 'memory_pressure'].includes(value.reason)
      && Number.isFinite(value.untilMs) && value.untilMs > now && value.untilMs <= now + 30 * 60_000) return value;
  } catch { /* missing or corrupt cooldown does not certify a pass */ }
  return undefined;
}

export function writeGateCooldown(file: string, state: GateCooldown): void {
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(state) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* already renamed */ }
  }
}
