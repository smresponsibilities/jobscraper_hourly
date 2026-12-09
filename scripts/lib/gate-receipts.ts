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
import type { DatabaseSync } from 'node:sqlite';
import { openQueueDatabase } from '../../src/autoapply/queue-connection.js';
import type { BotRunReport } from '../../src/autoapply/types.js';

/** Copy a receipt-bearing session dir into the durable receipts area before
 *  any deletion can run. Returns the destination, or undefined when the copy
 *  failed (caller must then treat the receipt as uncommitted evidence). */
export function preserveReceiptEvidence(sessionDir: string, receiptsRoot: string, attemptId: string): string | undefined {
  let staging: string | undefined;
  try {
    if (!attemptId || !fs.statSync(sessionDir).isDirectory()) return undefined;
    const safeAttempt = attemptId.replace(/[^a-zA-Z0-9._-]/g, '-');
    if (!safeAttempt || safeAttempt === '.' || safeAttempt === '..') return undefined;
    const destination = path.join(receiptsRoot, safeAttempt);
    const marker = '.receipt-copy-complete.json';
    const completed = (): boolean => {
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(destination,marker),'utf8'));
        return meta.version===1 && meta.attemptId===attemptId;
      }catch{return false;}
    };
    fs.mkdirSync(receiptsRoot,{recursive:true});
    if (fs.existsSync(destination)) return completed()?destination:undefined;
    staging=fs.mkdtempSync(path.join(receiptsRoot,'.receipt-stage-'));
    fs.cpSync(sessionDir,staging,{recursive:true});
    // A source session cannot provide the completion marker.
    const markerPath=path.join(staging,marker);
    if(fs.existsSync(markerPath))return undefined;
    const fd=fs.openSync(markerPath,'wx');
    try{fs.writeFileSync(fd,JSON.stringify({version:1,attemptId}),'utf8');fs.fsyncSync(fd);}
    finally{fs.closeSync(fd);}
    try{fs.renameSync(staging,destination);staging=undefined;}
    catch{return completed()?destination:undefined;}
    return completed()?destination:undefined;
  }catch{return undefined;}
  finally{
    if(staging)try{fs.rmSync(staging,{recursive:true,force:true});}catch{}
  }
}

/** Strict applied-write. Never swallows the error: the caller must be able to
 *  distinguish "committed" from "warned and continued". */
export function markAppliedStrict(dbPath: string, jobId: string, owner: string, receipt: BotRunReport['receipt']): { committed: boolean; error?: string } {
  if (!owner || !receipt || receipt.existing === true || !receipt.text?.trim() || !receipt.url || !Number.isFinite(Date.parse(receipt.verifiedAt))) return {committed:false,error:'Owner and observed receipt required'};
  let db: DatabaseSync;
  try {
    db = openQueueDatabase(dbPath);
  } catch (err) {
    return { committed: false, error: err instanceof Error ? err.message : String(err) };
  }
  try {
    const saved=db.prepare("UPDATE applications SET status='applied', payload=json_set(json_remove(payload,'$.gateDispatchIntent'),'$.status','applied','$.receipt',json(?),'$.appliedAt',?),owner=NULL,expires=NULL WHERE id=? AND status='applying' AND owner=? AND json_extract(payload,'$.gateDispatchIntent')=?").run(JSON.stringify(receipt),new Date().toISOString(),jobId,owner,owner);
    return saved.changes===1 ? {committed:true} : {committed:false,error:'Owned dispatch intent not found'};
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

export function claimJobForGate(dbPath: string, jobId: string, owner: string, expectedUrl?: string): { claimed: boolean; originalStatus?: string; error?: string } {
  let db: DatabaseSync;
  try {
    db = openQueueDatabase(dbPath);
  } catch (err) {
    return { claimed: false, error: err instanceof Error ? err.message : String(err) };
  }
  try {
    db.exec('BEGIN IMMEDIATE;');
    if (!owner) throw Error('Missing gate owner');
    const row = db.prepare('SELECT status,owner,payload,normalized_url FROM applications WHERE id = ?').get(jobId) as {status:string;owner:string|null;payload:string;normalized_url:string|null} | undefined;
    const payload=row ? JSON.parse(row.payload) : null;
    if (!row || (expectedUrl !== undefined && (!expectedUrl || (payload?.jobUrl || row.normalized_url) !== expectedUrl)) || row.owner || !payload || typeof payload!=='object' || Array.isArray(payload) || payload.gateDispatchIntent || payload.submissionAttempted===true || ['q02_dispatch_sent','q02_dispatch_unconfirmed','gate_dispatch_unconfirmed'].includes(payload.submissionPhase) || !['queued', 'paused_for_review'].includes(row.status)) {
      db.exec('COMMIT;');
      return { claimed: false, originalStatus: row?.status };
    }
    const originalStatus = row.status;
    const expires=Date.now()+GATE_LEASE_MS;
    const claimed=db.prepare("UPDATE applications SET status='applying', owner=?, expires=?, payload=json_set(payload,'$.gateDispatchIntent',?) WHERE id=? AND status=? AND owner IS NULL AND payload=?").run(owner,expires,owner,jobId,originalStatus,row.payload);
    if(claimed.changes!==1){db.exec('ROLLBACK;');return {claimed:false,originalStatus};}
    const worker=db.prepare('SELECT pid FROM workers WHERE owner=?').get(owner) as {pid:number}|undefined;
    if(worker && worker.pid!==process.pid)throw Error('Gate owner belongs to another worker');
    db.prepare('INSERT INTO workers(owner,pid,expires) VALUES(?,?,?) ON CONFLICT(owner) DO UPDATE SET expires=excluded.expires').run(owner,process.pid,expires);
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
    const db = openQueueDatabase(dbPath);
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        const expires=Date.now()+GATE_LEASE_MS;
        const renewed=db.prepare('UPDATE workers SET expires=? WHERE owner=? AND pid=?').run(expires,owner,process.pid);
        if(renewed.changes!==1){db.exec('ROLLBACK');return false;}
        const active=db.prepare("UPDATE applications SET expires=? WHERE owner=? AND status='applying' AND json_extract(payload,'$.gateDispatchIntent')=?").run(expires,owner,owner);
        db.exec('COMMIT');
        return active.changes>0;
      }catch(error){db.exec('ROLLBACK');throw error;}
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
    const db = openQueueDatabase(dbPath);
    try {
      if (!['queued','paused_for_review'].includes(originalStatus)) return false;
      const result = db.prepare("UPDATE applications SET status=?,owner=NULL,expires=NULL,payload=json_remove(payload,'$.gateDispatchIntent') WHERE id=? AND owner=? AND status='applying' AND json_extract(payload,'$.gateDispatchIntent')=?").run(originalStatus,jobId,owner,owner);
      return result.changes === 1;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

/** Atomic settlement only for a positively established pre-dispatch outcome.
 * Callers must establish runner settlement and closure before invoking this.
 * The claim is never cleared by an unqualified status write.
 */
export function settlePreDispatch(dbPath:string,jobId:string,owner:string,status:'queued'|'failed'|'paused_for_review'|'skipped',reason:string):boolean {
  if(!['queued','failed','paused_for_review','skipped'].includes(status))return false;
  try {
    const db=openQueueDatabase(dbPath);
    try {
      const result=db.prepare("UPDATE applications SET status=?,owner=NULL,expires=NULL,payload=json_set(json_remove(payload,'$.gateDispatchIntent'),'$.status',?,'$.error',?) WHERE id=? AND owner=? AND status='applying' AND json_extract(payload,'$.gateDispatchIntent')=?").run(status,status,reason,jobId,owner,owner);
      return result.changes===1;
    }finally{db.close();}
  }catch{return false;}
}

/** Preserve ambiguity durably. The original intent remains a cross-worker
 *  fence even after the active lease is relinquished. */
export function parkGateClaim(dbPath:string,jobId:string,owner:string):boolean {
  try {
    const db=openQueueDatabase(dbPath);
    try {
      const result=db.prepare("UPDATE applications SET status='paused_for_review',owner=NULL,expires=NULL,payload=json_set(payload,'$.submissionPhase','gate_dispatch_unconfirmed','$.reason','gate dispatch requires independent reconciliation') WHERE id=? AND owner=? AND status='applying' AND json_extract(payload,'$.gateDispatchIntent')=?").run(jobId,owner,owner);
      return result.changes===1;
    } finally {db.close();}
  } catch {return false;}
}
