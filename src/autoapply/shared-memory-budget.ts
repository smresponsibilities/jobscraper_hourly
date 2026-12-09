// src/autoapply/shared-memory-budget.ts
// P8: one shared RAM budget across gate and drain. Each side used to consult
// assessSystemMemoryPressure() independently, so a gate lane and a drain lane
// could both admit on the same machine reading. Consumers register their lane
// count with a live pid; admission subtracts other live consumers' lanes from
// the machine recommendation, floored at 1. Dead pids are ignored, so a
// crashed worker's registration never shrinks the budget.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface SharedMemoryBudgetOptions {
  registryPath: string;
  isPidAlive: (pid: number) => boolean;
  now?: () => number;
}

export interface BudgetConsumer {
  id: string;
  pid: number;
  lanes: number;
  at: string;
}

export interface SharedBudgetSummary {
  machineRecommendedLanes: number;
  activeLanesFromOtherConsumers: number;
  admittedLanes: number;
  consumers: BudgetConsumer[];
}

const REGISTRY_VERSION = 1;

/** Default cross-process consumer registry (P8 shared RAM budget). */
export const DEFAULT_RAM_CONSUMERS_PATH = path.resolve('state/autoapply/ram-consumers.json');

function readConsumers(registryPath: string): BudgetConsumer[] {
  let raw: string;
  try { raw = fs.readFileSync(registryPath, 'utf8'); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const parsed = JSON.parse(raw) as { version?: number; consumers?: BudgetConsumer[] };
  if (parsed?.version !== REGISTRY_VERSION || !Array.isArray(parsed.consumers) ||
      parsed.consumers.some(c => !c || typeof c.id !== 'string' || !Number.isInteger(c.pid) || c.pid <= 0 || !Number.isInteger(c.lanes) || c.lanes < 1 || c.lanes > 4)) {
    throw new Error('Invalid shared memory registry');
  }
  if (new Set(parsed.consumers.map(c => c.id)).size !== parsed.consumers.length) throw new Error('Duplicate RAM consumer identities');
  return parsed.consumers;
}

/** SQLite coordinates all updated writers; JSON remains readable by legacy diagnostics.
 *  The OS releases the database lock if a writer crashes. */
function withRegistryLock<T>(registryPath: string, fn: () => T): T {
  fs.mkdirSync(path.dirname(registryPath), {recursive:true});
  const db = new DatabaseSync(registryPath + '.lock.sqlite');
  try {
    db.exec('PRAGMA busy_timeout=750');
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  } finally { db.close(); }
}

function writeConsumers(registryPath: string, consumers: BudgetConsumer[]): void {
  fs.mkdirSync(path.dirname(registryPath), { recursive: true });
  const temporary = `${registryPath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({ version: REGISTRY_VERSION, consumers }, null, 2), 'utf8');
  fs.renameSync(temporary, registryPath);
}

/** Register (or refresh) this consumer's lane count. Refreshing an existing id
 *  updates lanes + timestamp instead of double-counting. */
export function registerMemoryConsumer(registryPath: string, id: string, pid: number, lanes: number): void {
  try {
    withRegistryLock(registryPath, () => {
      if (!id || !Number.isInteger(pid) || pid <= 0 || !Number.isInteger(lanes) || lanes < 1 || lanes > 4) throw new Error('Invalid RAM registration');
      const existing = readConsumers(registryPath);
      if (existing.some(c => c.id === id && c.pid !== pid)) throw new Error('RAM consumer belongs to a different PID');
      const consumers = existing.filter(c => c.id !== id);
      consumers.push({ id, pid, lanes, at: new Date().toISOString() });
      writeConsumers(registryPath, consumers);
    });
  } catch { console.warn('[RAM budget] consumer registration failed'); }
}

export function releaseMemoryConsumer(registryPath: string, id: string, ownerPid = process.pid): void {
  try {
    withRegistryLock(registryPath, () => {
      const current = readConsumers(registryPath);
      const consumers = current.filter(c => c.id !== id || c.pid !== ownerPid);
      if (consumers.length !== current.length) writeConsumers(registryPath, consumers);
    });
  } catch { console.warn('[RAM budget] consumer release failed'); }
}

/** Live consumers only (dead pid ignored); never expire a live PID by age. `selfId` excludes this consumer from the
 *  "others" subtraction so a consumer can register itself and then admit. */
export function summarizeSharedMemoryBudget(
  registryPath: string,
  machineRecommendedLanes: number,
  options: SharedMemoryBudgetOptions & { selfId?: string }
): SharedBudgetSummary {
  try {
    const live = readConsumers(registryPath).filter(consumer => options.isPidAlive(consumer.pid));
    const others = live.filter(c => c.id !== options.selfId);
    const activeLanesFromOtherConsumers = others.reduce((sum, c) => sum + c.lanes, 0);
    return { machineRecommendedLanes, activeLanesFromOtherConsumers, admittedLanes: Math.max(0, machineRecommendedLanes - activeLanesFromOtherConsumers), consumers: live };
  } catch {
    // Unknown state cannot grant new browser capacity.
    return { machineRecommendedLanes, activeLanesFromOtherConsumers: machineRecommendedLanes, admittedLanes: 0, consumers: [] };
  }
}

/** Atomic chunk admission, never a floor of one. Hold until all owned browsers close. */
export function reserveMemoryConsumer(registryPath: string, id: string, pid: number, machineLanes: number, requested: number, isPidAlive: (pid: number) => boolean): number {
  if (!id || !Number.isInteger(pid) || pid <= 0 || !Number.isFinite(machineLanes) || !Number.isFinite(requested) || machineLanes <= 0 || requested <= 0) return 0;
  try {
    return withRegistryLock(registryPath, () => {
      const live = readConsumers(registryPath).filter(c => isPidAlive(c.pid));
      // Do not resize an existing live reservation while browser work may be in flight.
      const existing = live.find(c => c.id === id);
      if (existing) return existing.pid === pid ? existing.lanes : 0;
      const occupied = live.reduce((sum,c) => sum+c.lanes,0);
      const admitted = Math.max(0, Math.min(4, Math.floor(requested), Math.floor(machineLanes)-occupied));
      if (admitted) writeConsumers(registryPath,[...live,{id,pid,lanes:admitted,at:new Date().toISOString()}]);
      return admitted;
    });
  } catch {
    console.warn('[RAM budget] atomic admission unavailable; no new lanes admitted');
    return 0;
  }
}
