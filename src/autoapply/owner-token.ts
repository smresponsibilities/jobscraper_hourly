// src/autoapply/owner-token.ts
// T5 (P8): owner-token reaping. Every automation browser is launched with
// --autoapply-owner=<token> and the launch appends {token, workerPid} to the
// registry JSONL. A reaper may only terminate a browser when BOTH hold:
//   - its parent is dead (orphan), and
//   - its owner token is explicitly registered to a dead worker.
// A live worker's token always protects its browser tree (active handoff,
// in-flight attempt). Exit is counted only after verification.
import fs from 'node:fs';
import path from 'node:path';

export const OWNER_TOKEN_REGISTRY_PATH = path.resolve('state/autoapply/browser-owner-registry.jsonl');
const OWNER_TOKEN_RE = /--autoapply-owner=([0-9a-fA-F-]{8,})/;

export interface OwnerTokenRecord {
  token: string;
  workerPid: number;
  browserPid?: number;
  at: string;
}

export interface BrowserCandidate {
  pid: number;
  parentPid: number;
  name: string;
  commandLine: string;
}

export function extractOwnerToken(commandLine: string): string | undefined {
  const match = OWNER_TOKEN_RE.exec(String(commandLine || ''));
  return match?.[1];
}

/** Append a launch record. Keeps the file bounded (last ~2000 lines past 5 MB). */
export function recordOwnerToken(registryPath: string, record: OwnerTokenRecord): void {
  try {
    fs.mkdirSync(path.dirname(registryPath), { recursive: true });
    try {
      const stat = fs.statSync(registryPath);
      if (stat.size > 5 * 1024 * 1024) {
        const lines = fs.readFileSync(registryPath, 'utf8').split('\n').filter(Boolean).slice(-2000);
        fs.writeFileSync(registryPath, lines.join('\n') + '\n', 'utf8');
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[ownership] registry compaction unavailable'); }
    fs.appendFileSync(registryPath, JSON.stringify(record) + '\n', 'utf8');
  } catch { console.warn('[ownership] registry append failed; unregistered browser must not be reaped'); }
}

/** token → workerPid of the most recent launch carrying that token. */
export function loadOwnerTokens(registryPath: string): Map<string, number> {
  const tokens = new Map<string, number>();
  try {
    if (!fs.existsSync(registryPath)) return tokens;
    const raw = fs.readFileSync(registryPath, 'utf8');
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const record = JSON.parse(trimmed) as OwnerTokenRecord;
        if (record?.token && Number.isInteger(record.workerPid) && record.workerPid > 0) {
          tokens.set(record.token, record.workerPid);
        }
      } catch { console.warn('[ownership] malformed registry record ignored'); }
    }
  } catch { console.warn('[ownership] registry unavailable'); }
  return tokens;
}

export function liveOwnerTokens(registryPath: string, isPidAlive: (pid: number) => boolean): Set<string> {
  const live = new Set<string>();
  for (const [token, workerPid] of loadOwnerTokens(registryPath)) {
    if (isPidAlive(workerPid)) live.add(token);
  }
  return live;
}

const PERSONAL_PROFILE_RE = /Profile\s+\d+|--profile-directory="?Default"?/i;

export interface ReaperDecision {
  reapable: number[];
  protectedLiveOwner: number[];
  protectedLiveParent: number[];
  protectedPersonalProfile: number[];
}

/** Pure selector: only positively owned orphans come back in `reapable`. */
export function selectOwnedOrphans(
  candidates: BrowserCandidate[],
  livePids: Set<number>,
  liveTokens: Set<string>,
  registeredDeadTokens: Set<string> = new Set<string>()
): ReaperDecision {
  const decision: ReaperDecision = { reapable: [], protectedLiveOwner: [], protectedLiveParent: [], protectedPersonalProfile: [] };
  for (const proc of candidates) {
    const name = proc.name.toLowerCase();
    if (!['chrome.exe', 'firefox.exe', 'camoufox.exe'].includes(name)) continue;
    if (livePids.has(proc.parentPid)) { decision.protectedLiveParent.push(proc.pid); continue; }
    if (name === 'chrome.exe' && PERSONAL_PROFILE_RE.test(proc.commandLine)) { decision.protectedPersonalProfile.push(proc.pid); continue; }
    const token = extractOwnerToken(proc.commandLine);
    if (token) {
      if (liveTokens.has(token)) { decision.protectedLiveOwner.push(proc.pid); continue; }
      if (registeredDeadTokens.has(token)) decision.reapable.push(proc.pid);
    }
  }
  return decision;
}
