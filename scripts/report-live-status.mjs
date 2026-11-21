import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

export function getRequisitionKey(url, fallbackId) {
  if (!url) return fallbackId;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (/^(?:boards|job-boards|boards\.eu|job-boards\.eu)\.greenhouse\.io$/.test(host)) {
      const id = /\/jobs\/(\d+)/.exec(parsed.pathname)?.[1] || parsed.searchParams.get('gh_jid') || parsed.searchParams.get('token');
      const tenant = parts[0] === 'embed' ? (parsed.searchParams.get('for') || 'embed') : parts[0];
      if (tenant && id) return `greenhouse:${tenant.toLowerCase()}:${id}`;
    }
    if (host === 'jobs.lever.co' && parts[0] && parts[1]) {
      return `lever:${parts[0].toLowerCase()}:${parts[1]}`;
    }
    if (host === 'jobs.ashbyhq.com' && parts[0] && parts[1]) {
      return `ashby:${parts[0].toLowerCase()}:${parts[1]}`;
    }
    if (host.endsWith('.myworkdayjobs.com')) {
      const tenant = host.split('.')[0];
      const jobPart = parts[parts.length - 1];
      if (tenant && jobPart) return `workday:${tenant.toLowerCase()}:${jobPart}`;
    }
    if (host.includes('smartrecruiters.com')) {
      const comp = parts[0];
      const id = parts[1];
      if (comp && id) return `smartrecruiters:${comp.toLowerCase()}:${id}`;
    }
  } catch {}
  return fallbackId;
}

/**
 * AP-MEASURE-01: True Required-Field Completion Metric
 * isFullyCompleted = (fieldsFound > 0) && (unmappedRequiredFields === 0) && (validationErrors === 0) && (reachesReviewStep === true)
 * Partial fills increment field counters for diagnostic telemetry but do not count toward cohort completion.
 */
export function isAttemptFullyCompleted(entry) {
  if (!entry) return false;
  // jobsFilled strictly requires unmappedRequiredFields === 0
  if (entry.unmappedRequiredFields !== 0) return false;
  if (entry.status === 'failed' || entry.status === 'skipped') return false;
  const fields = Number(entry.fieldsFound ?? entry.fieldsFilled ?? 0);
  if (fields <= 0) return false;
  const valErrors = Number(entry.validationErrors ?? 0);
  if (valErrors > 0) return false;
  const reachesReview = entry.reachesReviewStep === true || entry.isFullyCompleted === true || ['applied', 'submitted', 'paused_for_review'].includes(entry.status);
  return reachesReview;
}

/** Jobs are distinct within the window; field counts sum completed attempts and can include retries. */
export async function readHalfHourProgress(stateDir = path.resolve('state/autoapply/portal-review'), now = Date.now()) {
  const db = new DatabaseSync(path.join(stateDir, 'queue.sqlite'), { readOnly: true });
  let queue;
  try {
    db.exec('PRAGMA busy_timeout=1500;');
    queue = Object.fromEntries(db.prepare('SELECT status, COUNT(*) AS count FROM applications GROUP BY status').all().map(row => [row.status, Number(row.count)]));
  } finally { db.close(); }
  const start = now - 30 * 60 * 1000;
  const historyPath = path.join(stateDir, 'run-history.jsonl');
  const historyAvailable = fs.existsSync(historyPath);
  const attempts = new Map();
  let malformedLines = 0;
  let lastCompletedAt = null;
  if (historyAvailable) {
    const lines = createInterface({ input: fs.createReadStream(historyPath, 'utf8'), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { malformedLines++; continue; }
      if (!entry || typeof entry.jobId !== 'string' || !entry.jobId) continue;
      const finished = Date.parse(entry.finishedAt);
      if (!Number.isFinite(finished) || finished > now) continue;
      if (!lastCompletedAt || finished > Date.parse(lastCompletedAt)) lastCompletedAt = new Date(finished).toISOString();
      if (finished >= start) {
        const attemptKey = entry.attemptId || `${entry.jobId}:${entry.startedAt || entry.finishedAt}`;
        attempts.set(attemptKey, entry);
      }
    }
  }
  const filledJobs = new Set();
  const submittedJobs = new Set();
  let fieldsFilled = 0;
  let failedAttempts = 0;
  let reviewAttempts = 0;
  for (const entry of attempts.values()) {
    const fields = Number(entry.fieldsFilled);
    if (Number.isSafeInteger(fields) && fields > 0) { fieldsFilled += fields; }
    const reqKey = entry.canonicalKey || entry.requisitionKey || getRequisitionKey(entry.url, entry.jobId);
    if (isAttemptFullyCompleted(entry)) {
      filledJobs.add(reqKey);
    }
    if (['applied', 'submitted'].includes(entry.status) && entry.receiptVerified === true) {
      submittedJobs.add(reqKey);
    }
    if (entry.status === 'failed') failedAttempts++;
    if (entry.status === 'paused_for_review') reviewAttempts++;
  }
  return {
    at: new Date(now).toISOString(), windowStart: new Date(start).toISOString(), queue,
    completedAttempts: attempts.size, jobsFilled: filledJobs.size, confirmedSubmissions: submittedJobs.size,
    fieldsFilled, failedAttempts, reviewAttempts, lastCompletedAt, historyAvailable, malformedLines,
  };
}

/**
 * Cohort Accounting: Deduplicate by requisition in run-history.jsonl.
 * jobsFilled strictly requires unmappedRequiredFields === 0.
 * Confirmed submissions recorded strictly when receiptVerified === true.
 */
export async function readCohortProgress(stateDir = path.resolve('state/autoapply/portal-review'), now = Date.now()) {
  const historyPath = path.join(stateDir, 'run-history.jsonl');
  const historyAvailable = fs.existsSync(historyPath);
  const requisitions = new Map();
  let malformedLines = 0;
  let totalAttempts = 0;

  if (historyAvailable) {
    const lines = createInterface({ input: fs.createReadStream(historyPath, 'utf8'), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { malformedLines++; continue; }
      if (!entry || typeof entry.jobId !== 'string' || !entry.jobId) continue;
      totalAttempts++;
      const reqKey = entry.canonicalKey || entry.requisitionKey || getRequisitionKey(entry.url, entry.jobId);

      const existing = requisitions.get(reqKey);
      if (!existing) {
        requisitions.set(reqKey, entry);
      } else {
        if (isAttemptFullyCompleted(entry)) {
          requisitions.set(reqKey, entry);
        } else if (!isAttemptFullyCompleted(existing)) {
          const finishedNew = Date.parse(entry.finishedAt || entry.startedAt || 0);
          const finishedOld = Date.parse(existing.finishedAt || existing.startedAt || 0);
          if (finishedNew >= finishedOld) {
            requisitions.set(reqKey, entry);
          }
        }
      }
    }
  }

  const filledRequisitions = new Set();
  const confirmedSubmissions = new Set();
  let totalFieldsFilled = 0;

  for (const [reqKey, entry] of requisitions.entries()) {
    const fields = Number(entry.fieldsFilled);
    if (Number.isSafeInteger(fields) && fields > 0) {
      totalFieldsFilled += fields;
    }
    if (isAttemptFullyCompleted(entry)) {
      filledRequisitions.add(reqKey);
    }
    if (['applied', 'submitted'].includes(entry.status) && entry.receiptVerified === true) {
      confirmedSubmissions.add(reqKey);
    }
  }

  const totalRequisitions = requisitions.size;
  const jobsFilled = filledRequisitions.size;
  const cohortRate = totalRequisitions > 0 ? (jobsFilled / totalRequisitions) : 0;
  const cohortRatePct = (cohortRate * 100).toFixed(1) + '%';
  const confirmedCount = confirmedSubmissions.size;
  const submissionRate = totalRequisitions > 0 ? (confirmedCount / totalRequisitions) : 0;
  const submissionRatePct = (submissionRate * 100).toFixed(1) + '%';

  return {
    at: new Date(now).toISOString(),
    totalRequisitions,
    totalAttempts,
    jobsFilled,
    cohortRate,
    cohortRatePct,
    confirmedSubmissions: confirmedCount,
    submissionRate,
    submissionRatePct,
    totalFieldsFilled,
    historyAvailable,
    malformedLines,
  };
}

function printLegacyStatus() {
const db = new DatabaseSync('state/autoapply/portal-review/queue.sqlite', { readOnly: true });
const statusCounts = db.prepare('SELECT status, COUNT(*) as cnt FROM applications GROUP BY status').all();
console.log('=== QUEUE BREAKDOWN ===');
for (const s of statusCounts) {
  console.log(`${s.status}: ${s.cnt}`);
}
db.close();

console.log('\n=== LAST 10 COMPLETED RUNS (run-history.jsonl) ===');
const histPath = 'state/autoapply/portal-review/run-history.jsonl';
if (fs.existsSync(histPath)) {
  const lines = fs.readFileSync(histPath, 'utf8').trim().split('\n').filter(Boolean);
  const last10 = lines.slice(-10);
  for (const line of last10) {
    try {
      const j = JSON.parse(line);
      console.log(`- [${j.finishedAt || j.startedAt}] ${j.company} (${j.provider || 'ats'}): status=${j.status}, dur=${(j.durationMs/1000).toFixed(1)}s, reason="${j.reason || ''}"`);
    } catch {}
  }
}

}

if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  if (process.argv.includes('--half-hour')) {
    const stateIndex = process.argv.indexOf('--state');
    const stateDir = stateIndex === -1 ? undefined : process.argv[stateIndex + 1];
    if (stateIndex !== -1 && !stateDir) throw new Error('--state requires a directory');
    console.log(JSON.stringify(await readHalfHourProgress(stateDir)));
  } else if (process.argv.includes('--cohort')) {
    const stateIndex = process.argv.indexOf('--state');
    const stateDir = stateIndex === -1 ? undefined : process.argv[stateIndex + 1];
    if (stateIndex !== -1 && !stateDir) throw new Error('--state requires a directory');
    const report = await readCohortProgress(stateDir);
    console.log(JSON.stringify(report, null, 2));
  } else printLegacyStatus();
}
