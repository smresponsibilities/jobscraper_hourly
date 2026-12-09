// scripts/drain-handholds.ts
// Detached pass-1 queue drain: iterates unfinished struck-ledger entries and
// resolves each with the same policy the operator follows manually:
//   - lever cards class (invisible controls) -> PARKED_LEVER_CARDS_SCAN_GAP note
//   - DoorDash-style EEO essays -> PARKED_HUMAN_GAP (by design)
//   - submit dispatch proven / previous-submit guard -> SUBMITTED_ON_EVIDENCE
//   - otherwise run handholdOne (deterministic rerun + submit)
// Every decision writes HANDHELD-DISPOSITION.json + out/pass-1-handheld.jsonl.
//
// T3 (P3/P7) hardening:
//   - The 12-minute lockfile TOCTOU is replaced by acquireWorkerLock
//     (SQLite-mutex + owner-PID liveness). A live owner is never taken over;
//     a dead owner is reclaimed within one cycle; release re-checks the owner
//     PID so a slow first drain can no longer delete its successor's lock.
//   - park() appends a separate HANDHELD-DISPOSITION.json instead of
//     overwriting the detailed HANDHELD-OUTCOME.json the handhold wrote.
//   - The pending list is re-read before every entry, not once at startup.
//   - Ledger rows carry attemptId + requisitionKey; readers strip UTF-8 BOM.
import fs from 'node:fs';
import path from 'node:path';
import { handholdOne } from './handhold-job.js';
import { canonicalRequisition } from '../src/autoapply/identity.js';
import { acquireWorkerLock, releaseWorkerLock } from '../src/autoapply/worker-lock.js';
import { loadDotenv } from './lib/load-dotenv.js';

const STRUCK_JSONL = path.resolve(process.env.STRUCK_LEDGER_PATH || 'out/pass-1-struck.jsonl');
const HANDHELD_JSONL = path.resolve(process.env.HANDHELD_LEDGER_PATH || 'out/pass-1-handheld.jsonl');
const LOCK_PATH = path.resolve(process.env.DRAIN_LOCK_PATH || 'out/drain.lock');
const MAX_RUNS = Number(process.env.DRAIN_MAX || 12);

function readJson<T>(filePath: string): T | undefined {
  try {
    // Windows writers (Set-Content) can leave a UTF-8 BOM that breaks JSON.parse.
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')) as T;
  } catch {
    return undefined;
  }
}

function isPidRunningNode(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code !== 'ESRCH'; }
}

function isDispositioned(entry: StruckEntry): boolean {
  // A legacy HANDHELD-OUTCOME.json (old drains wrote the verdict there) or a
  // T3 HANDHELD-DISPOSITION.json both mean this entry is resolved.
  return fs.existsSync(path.join(entry.sessionDir, 'HANDHELD-DISPOSITION.json')) ||
    fs.existsSync(path.join(entry.sessionDir, 'HANDHELD-OUTCOME.json'));
}


interface StruckEntry {
  id?: string;
  url: string;
  company?: string;
  title?: string;
  location?: string;
  externalJobId?: string;
  ats?: string;
  reason?: string;
  sessionDir: string;
}

function pendingEntries(): StruckEntry[] {
  if (!fs.existsSync(STRUCK_JSONL)) return [];
  const entries = fs.readFileSync(STRUCK_JSONL, 'utf8')
    .replace(/^\uFEFF/, '')
    .split('\n').filter(Boolean)
    .map(l => JSON.parse(l) as StruckEntry)
    .filter(e => !isDispositioned(e));
  // PASS-3 cycle discipline: handhold receipt-class strikes FIRST — they are
  // the entries that convert to counted submissions (verified receipt or
  // previous-submit evidence). Validation-class reruns go after them.
  const receiptClass = (e: StruckEntry): number =>
    /no receipt|unconfirmed|verify manually|ambiguous|previous submit/i.test(String(e.reason || '')) ? 0 : 1;
  return entries.sort((a, b) => receiptClass(a) - receiptClass(b));
}

function park(entry: StruckEntry, verdict: string, evidence: string): void {
  // T3: the detailed outcome (attemptId, failures, submission telemetry) stays
  // immutable; the verdict is appended as a separate disposition artifact.
  const detailed = readJson<{ attemptId?: string }>(path.join(entry.sessionDir, 'HANDHELD-OUTCOME.json'));
  let requisitionKey: string | undefined;
  try { requisitionKey = canonicalRequisition(entry.url, entry.externalJobId || '')?.key || undefined; } catch { requisitionKey = undefined; }
  const disposition = {
    at: new Date().toISOString(),
    company: entry.company,
    url: entry.url,
    verdict,
    evidence,
    attemptId: detailed?.attemptId,
    requisitionKey,
  };
  fs.writeFileSync(path.join(entry.sessionDir, 'HANDHELD-DISPOSITION.json'), JSON.stringify(disposition, null, 2), 'utf8');
  fs.appendFileSync(HANDHELD_JSONL, JSON.stringify(disposition) + '\n', 'utf8');
  console.log(`PARKED ${entry.company || entry.url} -> ${verdict}`);
}

async function main(): Promise<void> {
  loadDotenv(); // PASS-3: .env never reached process.env before this — handholds had no mailbox and no model keys.
  // T3: one owner at a time. acquireWorkerLock reclaims a dead owner's lock
  // under a SQLite BEGIN IMMEDIATE mutex and refuses a live owner.
  if (!acquireWorkerLock(LOCK_PATH, isPidRunningNode)) {
    console.log('[DRAIN] another drain holds a live lock (out/drain.lock); exiting.');
    return;
  }
  try {
    await drainLoop();
  } finally {
    // releaseWorkerLock only removes the lock when this PID still owns it, so
    // a slow first drain can never delete a successor's fresh lock.
    releaseWorkerLock(LOCK_PATH);
  }
}

async function drainLoop(): Promise<void> {
  console.log(`[DRAIN] pending scan; runs capped at ${MAX_RUNS}`);
  let runs = 0;
  const processed = new Set<string>();
  for (;;) {
    if (runs >= MAX_RUNS) { console.log('[DRAIN] run cap reached; stopping.'); break; }
    // T3: re-snapshot before every entry — a concurrent writer (the gate
    // appending strikes) is picked up mid-run instead of acting on a startup
    // snapshot two drains could share.
    const entries = pendingEntries().filter(e => !processed.has(e.sessionDir));
    if (entries.length === 0) break;
    const entry = entries[0]!;
    processed.add(entry.sessionDir);
    runs++;
    const reason = `${entry.reason || ''}`.toLowerCase();
    const display = `${entry.company || entry.url} (${entry.ats})`;
    if (/form_state_divergence/i.test(reason)) {
      // PASS-3 sanctioned class: the SPA reset its form state before any fill
      // (whole form aria-invalid); a deterministic rerun re-strikes the same
      // state, so park without burning a run.
      park(entry, 'PARKED_FORM_STATE_DIVERGENCE', String(entry.reason || '').slice(0, 240));
      continue;
    }
    if (/validation or field errors|submit clicked; validation|no receipt|unconfirmed|verify manually/i.test(reason) && !/\bcaptcha|challenge|cloudflare/i.test(reason)) {
      // Submit-dispatched with guard evidence resolves as submitted-on-evidence
      // only after a probe run; otherwise the standard rerun decides.
      const code = await handholdOne(entry);
      if (code === 75) { console.log('[DRAIN] RAM admission deferred; leaving entry pending'); break; }
      if (code === 77) { console.error('[DRAIN] Attempt settlement or cleanup uncertain; stop batch for reconciliation.'); process.exitCode=77; break; }
      if (code === 76) { park(entry, 'PARKED_UNCERTAIN_DISPATCH', 'Independent receipt reconciliation required; no retry'); continue; }
      if (code === 0) {
        // Handheld to a verified receipt (or previous-submit guard): record the
        // win in the shared ledger with the session's own outcome text.
        let evidence = 'receipt verified by handhold rerun';
        try {
          const oc = JSON.parse(fs.readFileSync(path.join(entry.sessionDir, 'HANDHELD-OUTCOME.json'), 'utf8'));
          evidence = `submissionAttempted=${oc.submissionAttempted} phase=${oc.submissionPhase} requests=${oc.submissionRequests} reason=${String(oc.reason || '').slice(0, 120)}`;
        } catch {}
        park(entry, 'HANDHELD_SUBMITTED', evidence);
      }
      else if (code === 2) { console.log(`[DRAIN] ${display}: wall (${entry.reason}); parked.`); park(entry, 'PARKED_WALL', String(entry.reason || '').slice(0, 240)); }
      else if (code === 1) {
        // Still struck after a deterministic rerun: record the rerun's failures
        // (if any) as pass-2 evidence and park, so later drains do not loop.
        let failuresNote = 'no failed actions recorded; see session HANDHELD-OUTCOME.json';
        try {
          const oc = JSON.parse(fs.readFileSync(path.join(entry.sessionDir, 'HANDHELD-OUTCOME.json'), 'utf8'));
          if ((oc.failures || []).length) failuresNote = (oc.failures as Array<{ question?: string; error?: string }>).slice(0, 5).map(f => `${f.question || '?'}: ${f.error || ''}`).join(' | ');
        } catch {}
        park(entry, 'PARKED_UNRESOLVED', failuresNote);
      }
      console.log(`[DRAIN] ${display}: handhold exit ${code}`);
      continue;
    }
    // Everything else that entered the ledger but is not in a rerunnable class:
    if (/captcha|challenge|cloudflare/i.test(reason)) {
      park(entry, 'PARKED_CAPTCHA_EXCEPTION', String(entry.reason || '').slice(0, 240));
      continue;
    }
    const code = await handholdOne(entry);
      if (code === 75) { console.log('[DRAIN] RAM admission deferred; leaving entry pending'); break; }
      if (code === 77) { console.error('[DRAIN] Attempt settlement or cleanup uncertain; stop batch for reconciliation.'); process.exitCode=77; break; }
      if (code === 76) { park(entry, 'PARKED_UNCERTAIN_DISPATCH', 'Independent receipt reconciliation required; no retry'); continue; }
    console.log(`[DRAIN] ${display}: handhold exit ${code}`);
  }
  console.log('[DRAIN] done.');
}

main().catch((err) => {
  console.error(`[DRAIN] fatal: ${err instanceof Error ? err.stack || err.message : String(err)}`);
  process.exit(1);
});