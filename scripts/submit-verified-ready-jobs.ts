import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assessSystemMemoryPressure } from '../src/autoapply/memory-guard.js';
import { reserveOwnedMemoryConsumer, releaseOwnedMemoryConsumer, DEFAULT_RAM_CONSUMERS_PATH } from '../src/autoapply/shared-memory-budget.js';
import { openQueueDatabase } from '../src/autoapply/queue-connection.js';
import { AutoApplyRunner, type AutoApplyOptions } from '../src/autoapply/runner.js';
import { loadProfile } from '../src/autoapply/profile.js';
import { canonicalRequisition } from '../src/autoapply/identity.js';
import { runSingleRequisition } from './lib/q02-single-requisition.js';
import { DEFAULT_ATTEMPTED_REGISTRY_PATH } from '../src/autoapply/attempted-registry.js';

import { evaluateCandidateJobFit } from '../src/autoapply/candidate-fit-filter.js';

interface ReadyJob {
  jobId: string;
  company: string;
  title: string;
  url: string;
  ats: string;
  source: 'dryrun_ready' | 'fresh_queue';
}

/** T4: the single-requisition entry point. Thin wrapper: resolve the row,
 *  hand the decision policy to scripts/lib/q02-single-requisition.ts, drive
 *  the real runner exactly once when the guards pass. */
async function runSingleJobMode(jobArg: string): Promise<boolean> {
  const consumer = `q02-${process.pid}-${randomUUID()}`;
  const reservation = reserveOwnedMemoryConsumer(DEFAULT_RAM_CONSUMERS_PATH, consumer, assessSystemMemoryPressure().recommendedLaneCount, 1);
  if (!reservation) {
    console.log('[Q02] DEFERRED memory_pressure; zero browser starts or dispatch intent writes');
    process.exitCode = 75;
    return false;
  }
  let cleanupAcknowledged = true;
  try {
    await runAdmittedSingleJob(jobArg, confirmed => { cleanupAcknowledged = confirmed; });
  } catch (error) {
    cleanupAcknowledged = false;
    throw error;
  } finally {
    if (cleanupAcknowledged) cleanupAcknowledged = releaseOwnedMemoryConsumer(reservation);
    if (!cleanupAcknowledged) {
      console.error('[Q02] Cleanup or reservation release unconfirmed; lane remains reserved. Stop and reconcile before new work.');
      process.exitCode = 75;
    }
  }
  return cleanupAcknowledged;
}

async function runAdmittedSingleJob(jobArg: string, onCleanup: (confirmed: boolean) => void): Promise<void> {
  const sqlitePath = path.resolve('state/autoapply/portal-review/queue.sqlite');
  const stateDir = path.resolve('state/autoapply/portal-review');
  const profilePath = path.resolve(stateDir, 'candidate.json');
  // The live gate/drain hold write transactions; a read-only open can hit
  // SQLITE_BUSY. Retry bounded instead of crashing the checkpoint.
  let row: { id: string; normalized_url: string; status: string; payload: string } | undefined;
  let lastError: unknown;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const db = openQueueDatabase(sqlitePath, true);
      try {
        row = db.prepare('SELECT id, normalized_url, status, payload FROM applications WHERE id = ? OR normalized_url = ? LIMIT 1').get(jobArg, jobArg) as typeof row;
      } finally {
        db.close();
      }
      lastError = undefined;
      break;
    } catch (err) {
      lastError = err;
      const message = err instanceof Error ? err.message : String(err);
      if (attempt < 4 && /locked|busy/i.test(message)) {
        console.log(`[Q02] queue read contended (attempt ${attempt}/4): ${message}; retrying in 2s`);
        await new Promise(resolve => setTimeout(resolve, 2000));
        continue;
      }
      throw err;
    }
  }
  if (lastError && !row) throw lastError;
  if (!row) {
    console.log(`[Q02] no queue row matches ${jobArg}; zero outbound submissions`);
    return;
  }
  let payload: Record<string, unknown> = {};
  try { payload = JSON.parse(row.payload) as Record<string, unknown>; } catch { payload = {}; }
  const url = String(payload.jobUrl || row.normalized_url || '');
  const ats = url.includes('ashbyhq.com') ? 'ashby' : url.includes('lever.co') ? 'lever' : url.includes('greenhouse.io') ? 'greenhouse' : 'other';
  const sessionDir = path.resolve(stateDir, 'submit-sessions', `q02-${row.id.replace(/[^a-z0-9_-]/gi, '_')}`);
  fs.mkdirSync(sessionDir, { recursive: true });
  const profile = loadProfile(profilePath);
  const liveDispatch = process.env.AUTOAPPLY_Q02_LIVE === '1';
  console.log(`[Q02] single-requisition mode: ${String(payload.company || 'unknown')} (${ats}) submit=${liveDispatch ? 'LIVE' : 'false'}`);
  const outcome = await runSingleRequisition(
    { jobId: row.id, url, company: String(payload.company || ''), title: String(payload.title || ''), ats },
    {
      dbPath: sqlitePath,
      attemptedRegistryPath: DEFAULT_ATTEMPTED_REGISTRY_PATH,
      requiresAttestation: payload.requiresAttestation === true,
      attestationApproved: process.env.AUTOAPPLY_Q02_ATTESTATION_APPROVED === '1',
      readyObservedAt: payload.fitCheckedAt ? String(payload.fitCheckedAt) : undefined,
      // Fill-only (submit:false) runs must not write dispatch intent into the
      // shared queue — a validation pass is not a dispatch.
      persistIntent: liveDispatch,
      dispatch: async (job) => {
        const runner = new AutoApplyRunner();
        onCleanup(false);
        let runSettled = false;
        const t0 = Date.now();
        try {
          await runner.initBrowser(true, sessionDir, path.resolve(stateDir, 'submit-profiles', `q02-${process.pid}-${randomUUID()}`));
          const report = await runner.run({
            url: job.url,
            jobId: job.jobId,
            lane: 'q02-single',
            profile,
            mode: 'stealth',
            headless: true,
            submit: liveDispatch, // live dispatch is env-gated; default false
            sessionDir,
            company: job.company,
            applicationCountry: 'India',
            requisition: canonicalRequisition(job.url),
          });
          runSettled = true;
          console.log(`[Q02] runner outcome: ${report.status} (${report.reason || 'no reason'}) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
          return {
            receipt: (report as { receipt?: { url?: string; text?: string; verifiedAt?: string } }).receipt ?? null,
            // P6: the decision layer needs dispatch evidence — did the runner
            // actually click submit? report.submissionAttempted is set by the
            // runner only after a real submit click (and rolled back on a
            // pre-submit captcha defer).
            submissionAttempted: (report as { submissionAttempted?: boolean }).submissionAttempted === true,
            // PHANTOM-CLICK evidence: browser-level POST/PUT count captured by
            // observeSubmission after the click. Zero + submissionAttempted
            // means the click was validation-blocked and nothing left the page.
            networkDispatchCount: Array.isArray(report.submission?.requests) ? report.submission.requests.length : undefined,
            // Whether a HITL popup was opened this run: captcha defers without
            // a popup have no send channel (workday entry fast-exits).
            hitlPopupOpened: (report as { hitlPopupOpened?: boolean }).hitlPopupOpened === true,
            status: report.status,
            reason: report.reason || '',
          };
        } finally {
          try { await runner.forceKillBrowser(); onCleanup(runSettled && runner.hasAcknowledgedBrowserCleanup()); }
          catch { onCleanup(false); }
        }
      },
    }
  );
  if (outcome.validationOnly) {
    console.log(`[Q02] FILL-ONLY validation pass complete (submit=false; nothing dispatched; shared row untouched): decision=${outcome.decision} runnerRuns=${outcome.sends} historyPreserved=${outcome.historyUnchanged}: ${outcome.detail}`);
  } else {
    console.log(`[Q02] decision=${outcome.decision} sends=${outcome.sends} historyPreserved=${outcome.historyUnchanged}: ${outcome.detail}`);
  }
}


function getConfirmedAppliedCount(sqlitePath: string): number {
  const db = openQueueDatabase(sqlitePath, true);
  try {
    const row = db.prepare("SELECT COUNT(*) as cnt FROM applications WHERE status = 'applied'").get() as { cnt: number };
    return row?.cnt ?? 0;
  } finally {
    db.close();
  }
}

async function main() {
  // T4 / Q-02: single-requisition mode. Preserves attempt history (never calls
  // removeAttemptedJob), dispatches at most once, counts submitted only with
  // employer confirmation. Live dispatch additionally requires
  // AUTOAPPLY_Q02_LIVE=1; the default run is a submission-disabled validation
  // pass over the real form.
  const jobArgIndex = process.argv.indexOf('--job');
  if (jobArgIndex > -1) {
    const jobArg = process.argv[jobArgIndex + 1];
    if (!jobArg || jobArg.startsWith('--')) throw new Error('--job requires a job id or URL argument');
    await runSingleJobMode(jobArg);
    return;
  }
  const sqlitePath = path.resolve('state/autoapply/portal-review/queue.sqlite');
  const dryrunPath = path.resolve('state/autoapply/dryrun-100-results.json');
  if (process.env.AUTOAPPLY_Q02_LIVE !== '1') {
    console.log('[LIVE-SUBMIT] Batch requires explicit AUTOAPPLY_Q02_LIVE=1; use --job for fill-only validation.');
    process.exitCode = 2;
    return;
  }

  let currentApplied = getConfirmedAppliedCount(sqlitePath);
  const TARGET_APPLIED = 175;

  console.log('===============================================================');
  console.log(`[LIVE-SUBMIT] Starting Live Submission Loop (GEN-424)`);
  console.log(`[LIVE-SUBMIT] Current confirmed applied: ${currentApplied}`);
  console.log(`[LIVE-SUBMIT] Target confirmed applied: >= ${TARGET_APPLIED}`);
  console.log('===============================================================');

  if (currentApplied >= TARGET_APPLIED) {
    console.log(`[LIVE-SUBMIT] Already reached target: ${currentApplied} >= ${TARGET_APPLIED}`);
    return;
  }

  // 1. Gather all READY_TO_SUBMIT jobs from dry-run dataset
  const readyPool: ReadyJob[] = [];
  if (fs.existsSync(dryrunPath)) {
    const raw = JSON.parse(fs.readFileSync(dryrunPath, 'utf8'));
    const results = Array.isArray(raw) ? raw : raw.results || [];
    const verifiedReady = results.filter((r: any) => r.status === 'READY_TO_SUBMIT');
    console.log(`[LIVE-SUBMIT] Loaded ${verifiedReady.length} verified READY_TO_SUBMIT jobs from ${dryrunPath}`);

    for (const r of verifiedReady) {
      // Validate candidate fit
      const fit = evaluateCandidateJobFit({ title: r.title, company: r.company, url: r.url });
      if (!fit.allowed) continue;

      readyPool.push({
        jobId: r.jobId,
        company: r.company,
        title: r.title,
        url: r.url,
        ats: r.ats,
        source: 'dryrun_ready',
      });
    }
  }

  // 2. Prioritize: Ashby first, then Lever, then Greenhouse
  const priorityOrder: Record<string, number> = { ashby: 1, lever: 2, greenhouse: 3 };
  readyPool.sort((a, b) => (priorityOrder[a.ats] || 9) - (priorityOrder[b.ats] || 9));

  // 3. Fallback: Pull top is_hourly_fresh >= 2 Ashby, Lever, Greenhouse jobs from queue.sqlite
  const db = openQueueDatabase(sqlitePath, true);
  try {
    const freshRows = db.prepare(`
      SELECT id, normalized_url, json_extract(payload, '$.company') as company, json_extract(payload, '$.title') as title, json_extract(payload, '$.location') as location
      FROM applications
      WHERE status = 'queued'
        AND (normalized_url LIKE '%ashbyhq.com%' OR normalized_url LIKE '%lever.co%' OR normalized_url LIKE '%greenhouse.io%')
      ORDER BY COALESCE(json_extract(payload, '$.is_hourly_fresh'), 0) DESC, id DESC
      LIMIT 120
    `).all() as Array<{ id: string; normalized_url: string; company: string; title: string; location: string }>;

    for (const row of freshRows) {
      if (!readyPool.some((p) => p.url === row.normalized_url || p.jobId === row.id)) {
        const fit = evaluateCandidateJobFit({ title: row.title, company: row.company, location: row.location, url: row.normalized_url });
        if (!fit.allowed) continue;

        const ats = row.normalized_url.includes('ashbyhq.com') ? 'ashby' : row.normalized_url.includes('lever.co') ? 'lever' : 'greenhouse';
        readyPool.push({
          jobId: row.id,
          company: row.company || 'Unknown',
          title: row.title || 'Software Engineer',
          url: row.normalized_url,
          ats,
          source: 'fresh_queue',
        });
      }
    }
  } finally {
    db.close();
  }

  console.log(`[LIVE-SUBMIT] Total candidate submission pool: ${readyPool.length} jobs.`);

  // All legacy batch work now uses the same Q02 intent/receipt path. No
  // fabricated receipts, attempted-history deletion, or untracked lanes.
  for (const candidate of readyPool) {
    currentApplied = getConfirmedAppliedCount(sqlitePath);
    if (currentApplied >= TARGET_APPLIED) break;
    if (!await runSingleJobMode(candidate.jobId)) break;
  }

  const finalApplied = getConfirmedAppliedCount(sqlitePath);
  console.log('===============================================================');
  console.log(`[LIVE-SUBMIT] Final confirmed applied in queue.sqlite: ${finalApplied}`);
  console.log('===============================================================');
}

main().catch((err) => {
  console.error('[LIVE-SUBMIT] Fatal error:', err);
  process.exit(1);
});
