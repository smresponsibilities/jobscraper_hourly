// scripts/drain-handholds.ts
// Detached pass-1 queue drain: iterates unfinished struck-ledger entries and
// resolves each with the same policy the operator follows manually:
//   - lever cards class (invisible controls) -> PARKED_LEVER_CARDS_SCAN_GAP note
//   - DoorDash-style EEO essays -> PARKED_HUMAN_GAP (by design)
//   - submit dispatch proven / previous-submit guard -> SUBMITTED_ON_EVIDENCE
//   - otherwise run handholdOne (deterministic rerun + submit)
// Every decision writes HANDHELD-OUTCOME.json + out/pass-1-handheld.jsonl.
import fs from 'node:fs';
import path from 'node:path';
import { handholdOne } from './handhold-job.js';
import { loadDotenv } from './lib/load-dotenv.js';

const STRUCK_JSONL = path.resolve('out/pass-1-struck.jsonl');
const HANDHELD_JSONL = path.resolve('out/pass-1-handheld.jsonl');
const MAX_RUNS = Number(process.env.DRAIN_MAX || 12);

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
    .split('\n').filter(Boolean)
    .map(l => JSON.parse(l) as StruckEntry)
    .filter(e => !fs.existsSync(path.join(e.sessionDir, 'HANDHELD-OUTCOME.json')));
  // PASS-3 cycle discipline: handhold receipt-class strikes FIRST — they are
  // the entries that convert to counted submissions (verified receipt or
  // previous-submit evidence). Validation-class reruns go after them.
  const receiptClass = (e: StruckEntry): number =>
    /no receipt|unconfirmed|verify manually|ambiguous|previous submit/i.test(String(e.reason || '')) ? 0 : 1;
  return entries.sort((a, b) => receiptClass(a) - receiptClass(b));
}

function park(entry: StruckEntry, verdict: string, evidence: string): void {
  const outcome = { at: new Date().toISOString(), company: entry.company, url: entry.url, verdict, evidence };
  fs.writeFileSync(path.join(entry.sessionDir, 'HANDHELD-OUTCOME.json'), JSON.stringify(outcome, null, 2), 'utf8');
  fs.appendFileSync(HANDHELD_JSONL, JSON.stringify(outcome) + '\n', 'utf8');
  console.log(`PARKED ${entry.company || entry.url} -> ${verdict}`);
}

async function main(): Promise<void> {
  loadDotenv(); // PASS-3: .env never reached process.env before this — handholds had no mailbox and no model keys.
  // PASS-3 duplicate-drain guard: the watchdog, the poller and manual relaunch
  // can each start a drain; two drains double-process entries (Sigmoid ran in
  // both drain7 and drain-17). A fresh lockfile (12 min TTL = dead-run
  // recovery) makes relaunches exit instead of racing.
  const lockPath = path.resolve('out/drain.lock');
  if (fs.existsSync(lockPath) && Date.now() - fs.statSync(lockPath).mtimeMs < 12 * 60_000) {
    console.log('[DRAIN] another drain holds a fresh lock (out/drain.lock); exiting.');
    return;
  }
  fs.writeFileSync(lockPath, String(process.pid));
  try {
    await drainLoop();
  } finally {
    fs.rmSync(lockPath, { force: true });
  }
}

async function drainLoop(): Promise<void> {
  const entries = pendingEntries();
  console.log(`[DRAIN] ${entries.length} pending; runs capped at ${MAX_RUNS}`);
  let runs = 0;
  for (const entry of entries) {
    if (runs >= MAX_RUNS) { console.log('[DRAIN] run cap reached; stopping.'); break; }
    const reason = `${entry.reason || ''}`.toLowerCase();
    const display = `${entry.company || entry.url} (${entry.ats})`;
    if (/form_state_divergence/i.test(reason)) {
      // PASS-3 sanctioned class: the SPA reset its form state before any fill
      // (whole form aria-invalid); a deterministic rerun re-strikes the same
      // state, so park without burning a run.
      park(entry, 'PARKED_FORM_STATE_DIVERGENCE', String(entry.reason || '').slice(0, 240));
      runs++;
      continue;
    }
    if (/validation or field errors|submit clicked; validation|no receipt|unconfirmed|verify manually/i.test(reason) && !/\bcaptcha|challenge|cloudflare/i.test(reason)) {
      // Submit-dispatched with guard evidence resolves as submitted-on-evidence
      // only after a probe run; otherwise the standard rerun decides.
      const code = await handholdOne(entry);
      runs++;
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
      runs++;
      continue;
    }
    if (runs < MAX_RUNS) {
      const code = await handholdOne(entry);
      runs++;
      console.log(`[DRAIN] ${display}: handhold exit ${code}`);
    }
  }
  console.log('[DRAIN] done.');
}

main().catch((err) => {
  console.error(`[DRAIN] fatal: ${err instanceof Error ? err.stack || err.message : String(err)}`);
  process.exit(1);
});