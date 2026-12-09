// scripts/handhold-job.ts
// Interactive unstick for pass-1 struck jobs. Reopens the kept session with
// the REAL runner (resume + submit + preserved values), drives it to a receipt.
// The operator runs this repeatedly after fixing whatever the previous run
// could not answer, until the job submits.
//
// Usage: npx tsx scripts/handhold-job.ts <struck.jsonl-line> | (no args: newest
//   unfinished struck entry)
// Exit codes: 0 = submitted / receipt verified; 1 = struck again (printed
//   failed actions are the next fix list); 2 = permanent wall (give up).
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { assessSystemMemoryPressure } from '../src/autoapply/memory-guard.js';
import { reserveOwnedMemoryConsumer, releaseOwnedMemoryConsumer, DEFAULT_RAM_CONSUMERS_PATH } from '../src/autoapply/shared-memory-budget.js';
import path from 'node:path';
import { AutoApplyRunner, type AutoApplyOptions } from '../src/autoapply/runner.js';
import type { BotRunReport } from '../src/autoapply/types.js';
import { GroundedModel } from '../src/autoapply/grounded-model.js';
import { runWithHardTimeout } from '../src/autoapply/attempt-deadline.js';
import { JobActivityWatchdog } from '../src/autoapply/watchdog-timer.js';
import { loadProfile } from '../src/autoapply/profile.js';
import { canonicalRequisition } from '../src/autoapply/identity.js';
import { loadDotenv } from './lib/load-dotenv.js';
import { hasObservedApplicationReceipt } from '../src/autoapply/daemon-control.js';
import { claimJobForGate, renewGateClaim, releaseGateClaim, parkGateClaim, markAppliedStrict, preserveReceiptEvidence } from './lib/gate-receipts.js';
import { mailboxFromEnvironment } from '../src/autoapply/mailbox.js';
import { CredentialVault } from '../src/autoapply/vault.js';

interface StruckEntry {
  at?: string;
  attemptId?: string;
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

const STATE_DIR = path.resolve('state/autoapply/portal-review');
const PROFILE_PATH = path.join(STATE_DIR, 'candidate.json');
const STRUCK_JSONL = path.resolve('out/pass-1-struck.jsonl');
const WORKDAY_URL_RE = /myworkdayjobs\.com|myworkdaysite\.com/i;

function hardCapMs(url: string): number {
  return WORKDAY_URL_RE.test(url) ? 180_000 : 120_000;
}
function optionsEnvMailboxOff(): boolean {
  return process.env.AUTOAPPLY_MAILBOX_OFF === '1';
}

export async function handholdOne(entry: StruckEntry): Promise<number> {
  // A struck ledger is not authorization to repeat an uncertain application.
  if (!entry.id || !entry.url || /submit clicked|no receipt|unconfirmed|verify manually|ambiguous.dispatch|timed out|deadline/i.test(entry.reason || '') ||
      fs.existsSync(path.join(entry.sessionDir,'HANDHELD-OUTCOME.json'))) {
    console.log('[HANDHOLD] Missing identity or prior outcome requires independent review.');
    return 76;
  }
  const consumer = 'handhold-' + process.pid + '-' + randomUUID();
  const reservation=reserveOwnedMemoryConsumer(DEFAULT_RAM_CONSUMERS_PATH,consumer,assessSystemMemoryPressure().recommendedLaneCount,1);
  if (!reservation) {
    console.log('[HANDHOLD] DEFERRED memory_pressure; no browser started');
    return 75;
  }
  const dbPath=path.join(STATE_DIR,'queue.sqlite');
  const claim=claimJobForGate(dbPath,entry.id,consumer,entry.url);
  if(!claim.claimed || !claim.originalStatus) {
    if(!releaseOwnedMemoryConsumer(reservation)) return 77;
    console.log('[HANDHOLD] Queue identity or dispatch ownership unavailable; no browser started.');
    return 76;
  }
  const renewal=setInterval(()=>{renewGateClaim(dbPath,consumer);},30_000);
  renewal.unref();
  let cleanup=false;
  try {
    const result=await runAdmittedHandhold(entry,dbPath,consumer,claim.originalStatus,confirmed=>{cleanup=confirmed;});
    if(!cleanup) return 77;
    if(!releaseOwnedMemoryConsumer(reservation)) return 77;
    return result;
  } catch {
    parkGateClaim(dbPath,entry.id,consumer);
    // Keep the reservation charged when attempt settlement is unknown.
    console.error('[HANDHOLD] Attempt or cleanup uncertain; independent review required.');
    return 77;
  } finally {clearInterval(renewal);}
}

async function runAdmittedHandhold(entry: StruckEntry,dbPath:string,owner:string,originalStatus:string,onCleanup:(confirmed:boolean)=>void): Promise<number> {
  const capMs = hardCapMs(entry.url);
  const sessionDir = entry.sessionDir;
  const attemptId = `${entry.id || entry.url}:handhold:${Date.now()}`;
  if (!fs.existsSync(sessionDir)) fs.mkdirSync(sessionDir, { recursive: true });

  // Captcha is the one sanctioned exception (no human can solve visual grids
  // headless), so disable both the sidecar and the HITL popup here: a
  // captcha-struck rerun parks again and we classify it, not loop on it.
  // PASS-3 (2026-12-05, user-directed): the model resolver is back ON for the
  // fields deterministic rules cannot cover — Z.ai's free glm-5.3-flash tier
  // (key already in .env) with 10-15s per-call caps and grounded-schema
  // validation in GroundedModel. Deterministic rules still resolve first; the
  // resolver only ever sees the unresolved remainder, so the Finding-1
  // 16-43s-per-field burnout cannot repeat (429-heavy free tier fails fast
  // into its own cooldown instead of stalling a lane).
  process.env.LLM_FIELD_RESOLVER = '1';
  delete process.env.AUTOAPPLY_NO_MODEL;
  process.env.ATS_BLOCK_RESOURCES = '1';
  process.env.DISABLE_CAPTCHA_SIDECAR = '1';
  // PASS-3: keep the HITL popup ENABLED when the captcha agent is on — the
  // computer-use agent solves the grid in that popup window instead of a human.
  if (process.env.AUTOAPPLY_CAPTCHA_AGENT !== '1') process.env.AUTOAPPLY_DISABLE_HITL_POPUP = '1';
  // FIELD_DEADLINE-06: Greenhouse location/typeahead inputs regularly exceed
  // the 5s field deadline and get quarantined (supplyhouse `Location (City)*`
  // failed with field_timeout_quarantined); handholds grant 12s per field.
  process.env.FIELD_DEADLINE_MS = '20000';
  // STEP-BREAKER-06: handholds grant large forms their real budget (a 58-field
  // Greenhouse form with stealth pacing measured 322s deterministic-only).
  process.env.AUTOAPPLY_STEP_BUDGET_CAP_MS = '720000';
  // STEP-BREAKER-06: long forms front-load spend; 120s base + 6s/field.
  process.env.AUTOAPPLY_STEP_BUDGET_BASE_MS = '120000';
  process.env.AUTOAPPLY_PER_FIELD_BUDGET_MS = '6000';

  const profile = loadProfile(PROFILE_PATH) as any;
  if (profile?.documents?.resume && !path.isAbsolute(profile.documents.resume)) {
    profile.documents.resume = path.resolve(path.dirname(PROFILE_PATH), profile.documents.resume);
  }
  const runner = new AutoApplyRunner();
  const watchdog = new JobActivityWatchdog(capMs, 90_000);
  const errors: string[] = [];
  const mailbox = optionsEnvMailboxOff() ? undefined : mailboxFromEnvironment();
  const vault = optionsEnvMailboxOff() ? undefined : new CredentialVault(path.join(STATE_DIR, 'vault'));
  const options: AutoApplyOptions = {
    url: entry.url,
    jobId: entry.id,
    attemptId,
    lane: entry.ats || 'handhold',
    profile,
    mode: 'stealth',
    headless: true,
    submit: true,
    dryRun: false,
    resume: true, // re-enter from the kept session / apply endpoint
    preserveReviewedValues: true, // keep whatever survived from pass 1
    safeCrashRecovery: true,
    keepOpen: false,
    recordHistory: false,
    sessionDir,
    company: entry.company,
    applicationCountry: 'India',
    applicationLocation: entry.location,
    roleTitle: entry.title,
    jobTitle: entry.title,
    model: new GroundedModel(),
    requisition: canonicalRequisition(entry.url, entry.externalJobId),
    timeoutMs: capMs,
    activityWatchdog: watchdog,
    mailbox,
    vault,
  };
  let report: BotRunReport;
  let runSettled=false;
  try {
    report = await runWithHardTimeout(
      runner.run(options),
      capMs + 5_000,
      `Handhold ${entry.company || entry.url}`,
      () => {
        runner.abort();
        void runner.close().catch(() => 0);
      },
      () => watchdog.remainingMs(),
      () => runner.getLastVerifiedProgress()
    );
    runSettled=true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    report = {
      mode: 'stealth',
      url: entry.url,
      ats: entry.ats || 'unknown',
      startTime: new Date(Date.now() - 1000).toISOString(),
      endTime: new Date().toISOString(),
      durationMs: Math.min(360_000, capMs + 5_000),
      status: 'failed',
      reason: message.slice(0, 300),
      fieldsFound: 0,
      fieldsFilled: 0,
      unmappedFields: 0,
      unmappedRequiredFields: 0,
      validationErrors: 0,
      reachesReviewStep: false,
      isFullyCompleted: false,
      stepsTraversed: 0,
      submissionAttempted: true, // unknown on timeout; never advertise a safe retry
      humanInterventionRequired: false,
      actions: [],
      logs: [],
      attemptId,
    };
  } finally {
    await runner.close().catch(() => 0);
  }
  const cleanup=runSettled && runner.hasAcknowledgedBrowserCleanup();
  onCleanup(cleanup);
  const observed=hasObservedApplicationReceipt(report);
  const evidence=observed ? preserveReceiptEvidence(sessionDir,path.join(STATE_DIR,'receipts'),owner) : undefined;
  const submitted=!!(observed && evidence && entry.id && markAppliedStrict(dbPath,entry.id,owner,report.receipt).committed);
  const preDispatch=cleanup && report.submissionAttempted===false && !report.submission && !report.receipt && (report as {hitlPopupOpened?:boolean}).hitlPopupOpened!==true;
  const settled=submitted || !!(entry.id && (preDispatch ? releaseGateClaim(dbPath,entry.id,owner,originalStatus) : parkGateClaim(dbPath,entry.id,owner)));
  const failures = (report.actions || []).filter(a => a.status === 'failed' || a.status === 'needs_review');
  const outcome = {
    at: new Date().toISOString(),
    attemptId,
    submitted,
    status: report.status,
    reason: String(report.reason || '').slice(0, 300),
    fieldsFilled: report.fieldsFilled ?? 0,
    fieldsFound: report.fieldsFound ?? 0,
    submissionAttempted: report.submissionAttempted === true,
    submissionPhase: report.submission?.phase || '',
    submissionRequests: (report.submission?.requests || []).length,
    submissionUrls: (report.submission?.requests || []).slice(0, 5).map(r => String(r.url || '').slice(0, 160)),
    receiptObserved: !!report.receipt,
    failures: failures.map(a => ({ question: String(a.question || '').slice(0, 200), category: String(a.category || ''), status: a.status, error: String(a.error || '').slice(0, 200) })),
  };
  try {
    fs.writeFileSync(path.join(sessionDir, 'HANDHELD-OUTCOME.json'), JSON.stringify(outcome, null, 2), 'utf8');
  } catch (err) {
    console.warn(`[HANDHOLD] outcome write warning: ${err instanceof Error ? err.message : String(err)}`);
  }
  for (const f of failures) {
    console.log(`HANDHOLD-FAIL ${f.question} (${f.category || 'unknown'}) [${f.status}] ${f.error || ''}`);
  }
  console.log(`HANDHOLD-RESULT submitted=${submitted} status=${report.status} fields=${report.fieldsFilled}/${report.fieldsFound} reason=${String(report.reason || '').slice(0, 200)}`);
  if (!cleanup || !settled) return 77;
  if (!submitted && !preDispatch) return 76;
  return submitted ? 0 : /captcha|challenge|cloudflare|login|sign.?in|mailbox|otp|account/i.test(`${report.status} ${report.reason || ''}`) ? 2 : 1;
}
async function main(): Promise<void> {
  loadDotenv(); // PASS-3: direct CLI runs also need .env (mailbox + model keys).
  let entry: StruckEntry;
  const inline = process.argv[2];
  if (inline) {
    // Accept either the raw JSON line or a path to a file holding it (avoids
    // cmd.exe quote mangling on entries with backslashes).
    if (inline.endsWith('.json') && fs.existsSync(inline)) {
      // Tolerate a UTF-8 BOM (PowerShell 5 Set-Content -Encoding UTF8 writes one).
      entry = JSON.parse(fs.readFileSync(inline, 'utf8').replace(/^\uFEFF/, '')) as StruckEntry;
    } else {
      entry = JSON.parse(inline) as StruckEntry;
    }
  } else {
    if (!fs.existsSync(STRUCK_JSONL)) {
      console.error('[HANDHOLD] no struck ledger yet');
      process.exit(3);
    }
    const entries = fs.readFileSync(STRUCK_JSONL, 'utf8')
      .split('\n').filter(Boolean)
      .map(l => JSON.parse(l) as StruckEntry);
    const unfinished = entries.filter(e => !fs.existsSync(path.join(e.sessionDir, 'HANDHELD-OUTCOME.json')));
    if (!unfinished.length) {
      console.error('[HANDHOLD] no unfinished struck jobs');
      process.exit(3);
    }
    entry = unfinished[unfinished.length - 1]!;
  }
  const code = await handholdOne(entry);
  process.exit(code);
}

// PASS-3 (2026-12-05): this module's main() used to auto-run on IMPORT, so
// every drain-handholds run also launched a rogue concurrent handhold AND
// could process.exit(3) the whole drain mid-loop (the silent drain deaths).
// Only run when invoked as the entry script.
import { pathToFileURL } from 'node:url';

const invokedDirectly = Boolean(process.argv[1]) && pathToFileURL(process.argv[1]).href === import.meta.url;
if (invokedDirectly) {
  main().catch((err) => {
    console.error(`[HANDHOLD] fatal: ${err instanceof Error ? err.stack || err.message : String(err)}`);
    process.exit(1);
  });
}