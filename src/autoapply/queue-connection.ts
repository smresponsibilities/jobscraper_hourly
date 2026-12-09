import { DatabaseSync } from 'node:sqlite';

/** Configure each short-lived queue connection; busy_timeout is per connection. */
export function openQueueDatabase(filename: string, readOnly = false, busyMs = 5_000): DatabaseSync {
  if (!Number.isInteger(busyMs) || busyMs < 0 || busyMs > 15_000) throw new Error('invalid queue busy timeout');
  const db = new DatabaseSync(filename, { readOnly });
  try {
    db.exec('PRAGMA busy_timeout=' + busyMs);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function isQueueBusy(error: unknown): boolean {
  const code = (error as { code?: string; errcode?: number } | null)?.code;
  const errcode = (error as { errcode?: number } | null)?.errcode;
  return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED' ||
    (typeof errcode === 'number' && [5, 6].includes(errcode & 255)) ||
    /\b(?:database (?:table )?is locked|database is busy|SQLITE_BUSY|SQLITE_LOCKED)\b/i.test(String(error));
}
