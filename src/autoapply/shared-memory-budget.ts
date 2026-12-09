// src/autoapply/shared-memory-budget.ts
// P8: one shared RAM budget across gate and drain. Each side used to consult
// assessSystemMemoryPressure() independently, so a gate lane and a drain lane
// could both admit on the same machine reading. Consumers register their lane
// count with a live pid; admission subtracts other live consumers' lanes from
// the machine recommendation, floored at 1. Dead pids are ignored, so a
// crashed worker's registration never shrinks the budget.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readProcessBirth, observeProcessBirth, type BirthStatus } from './process-birth.js';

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
  // Unique reservation identity; a reused PID is never sufficient to release it.
  ownerToken?: string;
  workerBirth?: string;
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
      parsed.consumers.some(c => !c || typeof c.id !== 'string' || !Number.isInteger(c.pid) || c.pid <= 0 || !Number.isInteger(c.lanes) || c.lanes < 1 || c.lanes > 4 || (c.ownerToken !== undefined && (typeof c.ownerToken !== 'string' || !/^[a-f0-9-]{36}$/.test(c.ownerToken))))) {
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
      if (existing.some(c => c.id === id && (c.pid !== pid || c.ownerToken !== undefined))) throw new Error('RAM consumer belongs to a different PID');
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
      const consumers = current.filter(c => c.id !== id || c.pid !== ownerPid || c.ownerToken !== undefined);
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
    const live = readConsumers(registryPath).filter(consumer => consumer.ownerToken !== undefined || options.isPidAlive(consumer.pid));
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
      const live = readConsumers(registryPath).filter(c => c.ownerToken !== undefined || isPidAlive(c.pid));
      // Do not resize an existing live reservation while browser work may be in flight.
      const existing = live.find(c => c.id === id);
      if (existing) return existing.ownerToken === undefined && existing.pid === pid ? existing.lanes : 0;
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

/** Production admission: check RAM again inside the registry transaction,
 *  reserve a unique capability, and never infer browser shutdown from PID death.
 *  A crashed owner's reservation stays charged until operator reconciliation.
 *  Legacy rows are retained as well: an old PID is not proof its browser is gone.
 *  This is deliberately conservative on a low-memory machine. Mixed versions
 *  that bypass this protocol must not run alongside it.
 */
export const MIN_SHARED_FREE_RAM_BYTES = Math.ceil(1.4 * 1024 ** 3);
export interface OwnedMemoryReservation {
  readonly registryPath: string;
  readonly id: string;
  readonly pid: number;
  readonly ownerToken: string;
  readonly lanes: number;
  readonly workerBirth?: string;
}
let selfBirth: string | undefined;
export function reserveOwnedMemoryConsumer(
  registryPath: string, id: string, machineLanes: number, requested: number,
  freeMem: () => number = os.freemem
): OwnedMemoryReservation | null {
  if (!id || !Number.isInteger(machineLanes) || !Number.isInteger(requested) || machineLanes < 1 || requested < 1) return null;
  const workerBirth = selfBirth ??= readProcessBirth(process.pid);
  try {
    return withRegistryLock(registryPath, () => {
      const bytes = freeMem();
      if (!Number.isFinite(bytes) || bytes < MIN_SHARED_FREE_RAM_BYTES) return null;
      const consumers = readConsumers(registryPath);
      if (consumers.some(c => c.id === id)) return null;
      const occupied = consumers.reduce((sum,c) => sum+c.lanes,0);
      const lanes = Math.max(0, Math.min(4,requested,machineLanes-occupied));
      if (!lanes) return null;
      const reservation = {registryPath,id,pid:process.pid,ownerToken:randomUUID(),lanes,workerBirth};
      writeConsumers(registryPath,[...consumers,{id,pid:reservation.pid,ownerToken:reservation.ownerToken,workerBirth,lanes,at:new Date().toISOString()}]);
      return Object.freeze(reservation);
    });
  } catch {
    console.warn('[RAM budget] owned admission unavailable; no new lanes admitted');
    return null;
  }
}

/** Only a successfully closed browser workload may release its exact capability.
 *  Callers must not invoke this in a catch/finally that hides close failures.
 */
export function releaseOwnedMemoryConsumer(reservation: OwnedMemoryReservation): boolean {
  if (reservation.pid !== process.pid) return false;
  try {
    return withRegistryLock(reservation.registryPath, () => {
      const current = readConsumers(reservation.registryPath);
      const owned = current.find(c => c.id === reservation.id && c.pid === reservation.pid && c.ownerToken === reservation.ownerToken && c.workerBirth === reservation.workerBirth && c.lanes === reservation.lanes);
      if (!owned) return false;
      writeConsumers(reservation.registryPath,current.filter(c => c !== owned));
      return true;
    });
  } catch {
    console.warn('[RAM budget] owned release unavailable; reservation retained');
    return false;
  }
}

/** Read-only diagnostic. No classification grants permission to clear a lane:
 * browser descendants and submission evidence may still be unresolved.
 * Reports contain no owner tokens, URLs, browser command lines or raw profile data.
 */
export function inspectMemoryReservations(registryPath:string, observe:(pid:number,birth:string|undefined)=>BirthStatus=observeProcessBirth): {state:'observed'|'unavailable'; reservations:Array<{pid:number;lanes:number;owned:boolean;birthStatus:BirthStatus;action:'retain'}>} {
  try {
    return {state:'observed',reservations:readConsumers(registryPath).map(c=>({
      pid:c.pid,lanes:c.lanes,owned:!!c.ownerToken,birthStatus:observe(c.pid,c.workerBirth),action:'retain'
    }))};
  }catch{return {state:'unavailable',reservations:[]};}
}
