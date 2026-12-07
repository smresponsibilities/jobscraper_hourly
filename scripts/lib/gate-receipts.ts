// scripts/lib/gate-receipts.ts
// T1/T2 extraction from scripts/prove-100-jobs.ts. The gate script executes
// main() at import time, so every unit-tested behaviour must live here.
//
// T1 (P6): a receipt-verified submission used to lose its only local evidence
// because the gate deleted the session dir (rmSync) before the cross-connection
// markApplied UPDATE, and swallowed write errors — a crash or SQLITE_BUSY in
// that window leaves evidence gone and the row selectable again (duplicate
// dispatch risk). Order is now: persist receipt evidence → commit the applied
// write → only then delete non-struck sessions; a failed write keeps the
// evidence copy and demotes receiptVerified so metrics never count an
// uncommitted win.
//
// T2 (P5): a hard timeout synthesizes a zero-field report while the runner
// persists real progress to <sessionDir>/partial-report.json. The catch path
// now merges that partial into the result (same-attempt identity check), and
// the struck predicate recognizes timeouts so the replayable session survives.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Copy a receipt-bearing session dir into the durable receipts area before
 *  any deletion can run. Returns the destination, or undefined when the copy
 *  failed (caller must then treat the receipt as uncommitted evidence). */
export function preserveReceiptEvidence(sessionDir: string, receiptsRoot: string, attemptId: string): string | undefined {
  try {
    // Windows forbids ':' in directory names; attemptId is `<jobId>:<ms>`.
    const safeAttempt = attemptId.replace(/[^a-zA-Z0-9._-]/g, '-');
    const destination = path.join(receiptsRoot, safeAttempt);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    if (fs.existsSync(destination)) {
      // Exactly-once semantics: never overwrite an existing receipt bundle.
      return destination;
    }
    fs.cpSync(sessionDir, destination, { recursive: true });
    return destination;
  } catch {
    return undefined;
  }
}

/** Strict applied-write. Never swallows the error: the caller must be able to
 *  distinguish "committed" from "warned and continued". */
export function markAppliedStrict(dbPath: string, jobId: string): { committed: boolean; error?: string } {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath);
  } catch (err) {
    return { committed: false, error: err instanceof Error ? err.message : String(err) };
  }
  try {
    db.prepare("UPDATE applications SET status = 'applied' WHERE id = ? AND status != 'applied'").run(jobId);
    return { committed: true };
  } catch (err) {
    return { committed: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    try { db.close(); } catch { /* already closed on the failure path */ }
  }
}

export interface PartialReportShape {
  jobId?: unknown;
  updatedAt?: unknown;
  fieldsFound?: unknown;
  fieldsFilled?: unknown;
  unmappedFields?: unknown;
  stepsTraversed?: unknown;
  actions?: unknown;
  logs?: unknown;
  fillMs?: unknown;
  setupMs?: unknown;
  navigationMs?: unknown;
  authMs?: unknown;
  formEntryMs?: unknown;
  validationMs?: unknown;
  lastVerifiedProgress?: unknown;
}

export interface MergedPartialOutcome {
  merged: boolean;
  reason?: string;
  fieldsFound?: number;
  fieldsFilled?: number;
}

/**
 * T2: merge <sessionDir>/partial-report.json into a synthesized (zero-field)
 * timeout report. Identity gate: the partial must name this job and carry an
 * updatedAt no older than this attempt's start (attemptId is
 * `<jobId>:<startMs>`), so a stale partial from an earlier attempt is rejected.
 */
export function mergePartialEvidence<T extends Record<string, any>>(
  sessionDir: string,
  attemptId: string,
  report: T
): MergedPartialOutcome & { report: T } {
  const reject = (reason: string): MergedPartialOutcome & { report: T } => ({ merged: false, reason, report });
  const partialPath = path.join(sessionDir, 'partial-report.json');
  if (!fs.existsSync(partialPath)) return reject('no_partial');
  let partial: PartialReportShape;
  try {
    const raw = fs.readFileSync(partialPath, 'utf8');
    if (raw.length > 2 * 1024 * 1024) return reject('partial_too_large');
    partial = JSON.parse(raw) as PartialReportShape;
  } catch {
    return reject('partial_unreadable');
  }
  const attemptJobId = attemptId.includes(':') ? attemptId.slice(0, attemptId.lastIndexOf(':')) : attemptId;
  if (String(partial.jobId ?? '') !== String(attemptJobId)) return reject('job_mismatch');
  const startMs = Number(attemptId.slice(attemptJobId.length + 1));
  if (Number.isFinite(startMs) && startMs > 0 && typeof partial.updatedAt === 'string') {
    const updatedMs = Date.parse(partial.updatedAt);
    if (!Number.isFinite(updatedMs) || updatedMs < startMs - 5_000) return reject('stale_attempt');
  }
  const num = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const setMax = (key: string): void => {
    (report as Record<string, unknown>)[key] = Math.max(num((report as Record<string, unknown>)[key]), num((partial as Record<string, unknown>)[key]));
  };
  setMax('fieldsFound');
  setMax('fieldsFilled');
  setMax('unmappedFields');
  setMax('stepsTraversed');
  const timings = ['setupMs', 'navigationMs', 'authMs', 'formEntryMs', 'fillMs', 'validationMs'] as const;
  for (const key of timings) {
    if (num(partial[key]) > 0 && !num(report[key])) (report as Record<string, unknown>)[key] = num(partial[key]);
  }
  if (Array.isArray(partial.actions) && (!Array.isArray(report.actions) || report.actions.length === 0)) {
    (report as Record<string, unknown>).actions = partial.actions;
  }
  if (Array.isArray(partial.logs) && (!Array.isArray(report.logs) || report.logs.length === 0)) {
    (report as Record<string, unknown>).logs = partial.logs;
  }
  if (partial.lastVerifiedProgress) {
    (report as Record<string, unknown>).lastVerifiedProgress = partial.lastVerifiedProgress;
  }
  return { merged: true, fieldsFound: num(partial.fieldsFound), fieldsFilled: num(partial.fieldsFilled), report };
}

/** True when a partial report for THIS attempt (not a stale one) is on disk. */
export function hasCurrentPartial(sessionDir: string, attemptId: string): boolean {
  try {
    const partialPath = path.join(sessionDir, 'partial-report.json');
    const raw = fs.readFileSync(partialPath, 'utf8');
    const partial = JSON.parse(raw) as PartialReportShape;
    const attemptJobId = attemptId.includes(':') ? attemptId.slice(0, attemptId.lastIndexOf(':')) : attemptId;
    if (String(partial.jobId ?? '') !== String(attemptJobId)) return false;
    const startMs = Number(attemptId.slice(attemptJobId.length + 1));
    if (Number.isFinite(startMs) && startMs > 0 && typeof partial.updatedAt === 'string') {
      const updatedMs = Date.parse(partial.updatedAt);
      return Number.isFinite(updatedMs) && updatedMs >= startMs - 5_000;
    }
    return true;
  } catch {
    return false;
  }
}

/** Struck predicate for the handhold ledger. T2 adds timed out/deadline so a
 *  hard timeout with retained fill progress becomes a struck (replayable)
 *  row instead of an undocumented stall whose session gets deleted. */
export const STRUCK_RE = /validation|unmapped|unfilled|required|no receipt|unconfirmed|verify manually|needs human|needs review|parked|did not stabilize|did not change|unchanged|review the current form|waiting for application requests|step limit|step_timeout|circuit_break|ready for submission|timed out|deadline/i;

export interface StruckCandidateReport {
  status?: string;
  reason?: string;
  fieldsFilled?: number;
}

export function isStruckResult(report: StruckCandidateReport, replaced: boolean): boolean {
  if (replaced) return false;
  if ((Number(report.fieldsFilled) || 0) < 1) return false;
  return ['paused_for_review', 'failed', 'blocked_circuit_break'].includes(String(report.status || '')) &&
    STRUCK_RE.test(`${report.status ?? ''} ${report.reason ?? ''}`);
}

// ---------------------------------------------------------------------------
// P3: cross-process claim atomicity. The gate previously evaluated rows
// without claiming them, so a gate and a drain could work the same row at
// once. These functions mirror src/autoapply/store.ts semantics exactly:
//   - claim flips queued/paused_for_review -> applying with an owner token and
//     a 120 s lease, under the same BEGIN IMMEDIATE discipline SQLite gives us
//     via a single UPDATE's atomicity (changes==1 means exactly one winner);
//   - the lease is renewed while the attempt runs (the store heartbeats the
//     same way), so a slow attempt is never stolen while its worker lives;
//   - a crashed owner's rows are recovered by the store's recover() on the
//     next open (dead pid or expired lease -> paused_for_review), which is the
//     same crash path the drain already relies on;
//   - release restores the original status unless the row left 'applying'
//     (markApplied set 'applied', or a terminal writer already moved it).
// ---------------------------------------------------------------------------

export const GATE_LEASE_MS = 120_000;

export function claimJobForGate(dbPath: string, jobId: string, owner: string): { claimed: boolean; originalStatus?: string; error?: string } {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath);
  } catch (err) {
    return { claimed: false, error: err instanceof Error ? err.message : String(err) };
  }
  try {
    db.exec('PRAGMA busy_timeout=5000;');
    db.exec('BEGIN IMMEDIATE;');
    const row = db.prepare('SELECT status FROM applications WHERE id = ?').get(jobId) as { status: string } | undefined;
    if (!row || !['queued', 'paused_for_review'].includes(row.status)) {
      db.exec('COMMIT;');
      return { claimed: false, originalStatus: row?.status };
    }
    const originalStatus = row.status;
    db.prepare("UPDATE applications SET status = 'applying', owner = ?, expires = ? WHERE id = ? AND status = ?")
      .run(owner, Date.now() + GATE_LEASE_MS, jobId, originalStatus);
    db.exec('COMMIT;');
    return { claimed: true, originalStatus };
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch { /* not in a transaction */ }
    return { claimed: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    try { db.close(); } catch { /* already closed */ }
  }
}

export function renewGateClaim(dbPath: string, owner: string): boolean {
  try {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('PRAGMA busy_timeout=5000;');
      const expires = Date.now() + GATE_LEASE_MS;
      db.prepare('UPDATE applications SET expires = ? WHERE owner = ? AND status = ?').run(expires, owner, 'applying');
      db.prepare('UPDATE workers SET expires = ? WHERE owner = ?').run(expires, owner);
      db.prepare('INSERT OR REPLACE INTO workers(owner, pid, expires) VALUES(?, ?, ?)').run(owner, process.pid, expires);
      return true;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

/** Restore the pre-claim status. Never touches rows that left 'applying'
 *  (applied / skipped_closed / another writer's transition). */
export function releaseGateClaim(dbPath: string, jobId: string, owner: string, originalStatus: string): boolean {
  try {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('PRAGMA busy_timeout=5000;');
      const result = db.prepare("UPDATE applications SET status = ?, owner = NULL, expires = NULL WHERE id = ? AND owner = ? AND status = 'applying'")
        .run(originalStatus, jobId, owner);
      return result.changes === 1;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

/** After a committed applied write, clear the lease columns so the row does
 *  not look like an in-flight claim to the recovery sweeps. */
export function clearGateLease(dbPath: string, jobId: string): void {
  try {
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare("UPDATE applications SET owner = NULL, expires = NULL WHERE id = ? AND status = 'applied'").run(jobId);
    } finally {
      db.close();
    }
  } catch { /* best-effort */ }
}

