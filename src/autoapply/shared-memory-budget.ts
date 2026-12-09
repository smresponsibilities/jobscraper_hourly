// src/autoapply/shared-memory-budget.ts
// P8: one shared RAM budget across gate and drain. Each side used to consult
// assessSystemMemoryPressure() independently, so a gate lane and a drain lane
// could both admit on the same machine reading. Consumers register their lane
// count with a live pid; admission subtracts other live consumers' lanes from
// the machine recommendation, floored at 1. Dead pids are ignored, so a
// crashed worker's registration never shrinks the budget.
import fs from 'node:fs';
import path from 'node:path';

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
  try {
    if (!fs.existsSync(registryPath)) return [];
    const raw = fs.readFileSync(registryPath, 'utf8');
    const parsed = JSON.parse(raw) as { version?: number; consumers?: BudgetConsumer[] };
    if (parsed?.version !== REGISTRY_VERSION || !Array.isArray(parsed.consumers)) return [];
    return parsed.consumers.filter(c => c && typeof c.id === 'string' && Number.isInteger(c.pid) && c.pid > 0 && Number.isInteger(c.lanes));
  } catch {
    return [];
  }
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
    const consumers = readConsumers(registryPath).filter(c => c.id !== id);
    consumers.push({ id, pid, lanes: Math.max(1, Math.min(4, lanes)), at: new Date().toISOString() });
    writeConsumers(registryPath, consumers);
  } catch { console.warn('[RAM budget] consumer registration failed'); }
}

export function releaseMemoryConsumer(registryPath: string, id: string): void {
  try {
    const consumers = readConsumers(registryPath).filter(c => c.id !== id);
    writeConsumers(registryPath, consumers);
  } catch { console.warn('[RAM budget] consumer release failed'); }
}

/** Live consumers only (dead pid ignored); stale entries older than 30 minutes
 *  with a dead pid are pruned on read. `selfId` excludes this consumer from the
 *  "others" subtraction so a consumer can register itself and then admit. */
export function summarizeSharedMemoryBudget(
  registryPath: string,
  machineRecommendedLanes: number,
  options: SharedMemoryBudgetOptions & { selfId?: string }
): SharedBudgetSummary {
  const nowMs = (options.now ?? Date.now)();
  const live: BudgetConsumer[] = [];
  for (const consumer of readConsumers(registryPath)) {
    // A dead pid never counts: its registration is a leftover from a crashed
    // worker and must not shrink the shared budget.
    if (!options.isPidAlive(consumer.pid)) continue;
    const ageMs = nowMs - Date.parse(consumer.at || '');
    if (Number.isFinite(ageMs) && ageMs > 30 * 60_000) continue; // ancient entry
    live.push(consumer);
  }
  const others = live.filter(c => c.id !== options.selfId);
  const activeLanesFromOtherConsumers = others.reduce((sum, c) => sum + c.lanes, 0);
  const admittedLanes = Math.max(1, machineRecommendedLanes - activeLanesFromOtherConsumers);
  return { machineRecommendedLanes, activeLanesFromOtherConsumers, admittedLanes, consumers: live };
}
