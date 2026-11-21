import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// SQLite's OS lock serializes stale-file reclamation and releases automatically on crash.
function withAcquisitionLock<T>(lockPath: string, action: () => T): T {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const guard = new DatabaseSync(`${lockPath}.guard.sqlite`);
  try {
    guard.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE;');
    const result = action();
    guard.exec('COMMIT;');
    return result;
  } finally { guard.close(); }
}

export function acquireWorkerLock(lockPath: string, isLiveOwner: (pid: number) => boolean): boolean {
  try {
    return withAcquisitionLock(lockPath, () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const fd = fs.openSync(lockPath, 'wx', 0o600);
          try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })); }
          finally { fs.closeSync(fd); }
          return true;
        } catch (error: any) {
          if (error?.code !== 'EEXIST') return false;
        }
        let owner: { pid: number };
        try { owner = JSON.parse(fs.readFileSync(lockPath, 'utf8')); }
        catch (error: any) { if (error?.code === 'ENOENT') continue; return false; }
        if (!owner || !Number.isInteger(owner.pid) || owner.pid <= 0) return false;
        if (owner.pid === process.pid) {
          fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
          return true;
        }
        if (isLiveOwner(owner.pid)) return false;
        fs.unlinkSync(lockPath);
      }
      return false;
    });
  } catch { return false; }
}

export function releaseWorkerLock(lockPath: string): void {
  try {
    withAcquisitionLock(lockPath, () => {
      const owner = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (owner?.pid === process.pid) fs.unlinkSync(lockPath);
    });
  } catch { /* Never remove another worker's lock or an unreadable lock. */ }
}
