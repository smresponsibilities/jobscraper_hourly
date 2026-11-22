process.env.ENABLE_SMARTRECRUITERS ||= '1';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { AutoApplyRunner } from '../src/autoapply/runner.js';
import { loadProfile } from '../src/autoapply/profile.js';
import { CredentialVault } from '../src/autoapply/vault.js';
import { mailboxFromEnvironment } from '../src/autoapply/mailbox.js';
import { canonicalRequisition } from '../src/autoapply/identity.js';
import { isSupportedDirectAtsJobUrl } from '../src/autoapply/preflight.js';
import { runWithHardTimeout } from '../src/autoapply/attempt-deadline.js';
import { JobActivityWatchdog, MAX_ADAPTIVE_ATTEMPT_MS } from '../src/autoapply/watchdog-timer.js';

const state = path.resolve('state/autoapply/portal-review');
const jobId = process.argv[2];
const checkOnly = process.argv.includes('--check');
const retryReviewed = process.argv.includes('--retry-reviewed');
const headed = process.argv.includes('--headed');
const allowSubmit = process.argv.includes('--submit');
const redact = (value: string) => value.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]').replace(/https?:\/\/\S+/gi, '[URL]').slice(0, 250);

async function main(): Promise<void> {
  if (!jobId || !/^[a-zA-Z0-9_-]{1,200}$/.test(jobId)) throw new Error('Usage: handhold-failure-canary.ts JOB_ID [--check]');
  const profile = loadProfile(path.join(state, 'candidate.json'));
  const candidateId = createHash('sha256').update(profile.personal.email.trim().toLowerCase()).digest('hex').slice(0, 20);
  const db = new DatabaseSync(path.join(state, 'queue.sqlite'), { readOnly: true });
  let row: any;
  try {
    db.exec('PRAGMA busy_timeout=5000; BEGIN');
    row = db.prepare('SELECT * FROM applications WHERE candidate_id=? AND id=?').get(candidateId, jobId);
    if (!row || !['failed', 'paused_for_review', 'queued'].includes(row.status)) throw new Error('Canary requires an existing failed/review/queued job for this candidate');
    const event = db.prepare("SELECT 1 FROM application_events WHERE candidate_id=? AND job_id=? AND phase IN ('submit_clicked','submit_dispatched','submit_confirmed') LIMIT 1").get(candidateId, jobId);
    if (event) throw new Error('Submission evidence exists; receipt-only review required');
    db.exec('COMMIT');
  } finally { db.close(); }
  const job = JSON.parse(row.payload);
  if (/submit clicked|previous submit|ambiguous|unconfirmed|verify (?:employer )?receipt/i.test(String(row.last_error || job.reason || job.error || ''))) throw new Error('Ambiguous outcome requires receipt-only review');
  const url = job.jobUrl || job.url || row.normalized_url;
  if (!isSupportedDirectAtsJobUrl(url)) throw new Error('Supported direct ATS requisition required');
  const original = path.join(state, 'applications', createHash('sha256').update(row.canonical_key || url).digest('hex').slice(0, 20));
  const checkpointFile = path.join(original, 'checkpoint.json');
  const dispatched = (value: any) => value?.submissionAttempted === true || ['clicked', 'dispatched', 'confirmed'].includes(value?.submission?.phase) || value?.actions?.some((action: any) => action.type === 'submit');
  if (fs.existsSync(checkpointFile)) {
    const checkpoint = JSON.parse(fs.readFileSync(checkpointFile, 'utf8'));
    const report = checkpoint.report;
    if (checkpoint.applicationUrl !== url || report?.submissionAttempted !== false || job.receipt || report.receipt || dispatched(job) || dispatched(report)) throw new Error('Same-job explicit pre-submit checkpoint without receipt is required');
  } else if (row.status !== 'queued' || job.receipt || dispatched(job)) {
    throw new Error('Same-job explicit pre-submit checkpoint without receipt is required');
  }
  const partialFile = path.join(original, 'partial-report.json');
  if (fs.existsSync(partialFile) && dispatched(JSON.parse(fs.readFileSync(partialFile, 'utf8')))) throw new Error('Partial report contains submit evidence; receipt-only review required');
  if (checkOnly) { console.log(JSON.stringify({ sourceJobId: jobId, safePreSubmit: true, originalStatus: row.status, checkOnly: true })); return; }
  const lockFile = path.join(state, 'worker.lock');
  if (fs.existsSync(lockFile)) {
    const owner = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) throw new Error('Worker lock cannot be verified');
    try { process.kill(owner.pid, 0); throw new Error('Production worker is alive; enter graceful maintenance before canary'); }
    catch (error: any) { if (error.code !== 'ESRCH') throw error; }
  }
  const outputRoot = path.resolve('out/canary');
  fs.mkdirSync(outputRoot, { recursive: true });
  const sessionDir = fs.mkdtempSync(path.join(outputRoot, `${jobId}-`));
  for (const file of ['checkpoint.json', 'storage-state.json']) if (fs.existsSync(path.join(original, file))) fs.copyFileSync(path.join(original, file), path.join(sessionDir, file));
  const runner = new AutoApplyRunner();
  const mailbox = mailboxFromEnvironment();
  const vault = new CredentialVault(path.join(state, 'vault'));
  const watchdog = new JobActivityWatchdog(300_000, 180_000, MAX_ADAPTIVE_ATTEMPT_MS);
  const startedAt = Date.now();
  let result: Record<string, unknown> = {};
  try {
    const outcome = await runWithHardTimeout(runner.run({
      url, profile, company: job.company, applicationCountry: 'India', applicationLocation: job.location,
      applicationBrief: job.description ? { title: job.title, company: job.company, text: job.description } : undefined,
      requisition: canonicalRequisition(url, job.externalJobId), vault, mailbox, sessionDir,
      browserProfileDir: path.join(sessionDir, 'browser-profile'), mode: 'stealth', headless: !headed,
      submit: allowSubmit, resume: fs.existsSync(checkpointFile), retryReviewed, recordHistory: false,
      activityWatchdog: watchdog, timeoutMs: MAX_ADAPTIVE_ATTEMPT_MS,
    }), MAX_ADAPTIVE_ATTEMPT_MS, 'Failure canary', () => { runner.abort(); void runner.close(); }, () => watchdog.remainingMs());
    result = { sourceJobId: jobId, submit: allowSubmit, status: outcome.status, reason: redact(outcome.reason || ''), fieldsFound: outcome.fieldsFound, fieldsFilled: outcome.fieldsFilled, steps: outcome.stepsTraversed, submissionAttempted: outcome.submissionAttempted === true,
      logs: outcome.logs.filter(line => !/password|token|answer|value|phone|email/i.test(line)).slice(-6).map(redact) };
    if (!allowSubmit && outcome.submissionAttempted) throw new Error('Unexpected submit evidence during submission-disabled canary');
  } catch (error: any) {
    runner.abort();
    result = { ...result, sourceJobId: jobId, submit: false, status: 'canary_error', reason: redact(error.message || String(error)) };
    process.exitCode = 1;
  } finally { await runner.close().catch(() => {}); await mailbox?.close().catch(() => {}); }
  result.elapsedMs = Date.now() - startedAt;
  result.sessionDir = sessionDir;
  fs.writeFileSync(path.join(sessionDir, 'result.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
}
main().catch(error => { console.error(JSON.stringify({ status: 'refused', reason: redact(error.message || String(error)) })); process.exitCode = 1; });
