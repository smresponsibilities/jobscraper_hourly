import { stopFlagPath, isStopRequested, waitForDaemonWake, hasObservedApplicationReceipt } from '../src/autoapply/daemon-control.js';
process.env.ENABLE_SMARTRECRUITERS ||= '1';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { execSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { acquireWorkerLock, releaseWorkerLock } from '../src/autoapply/worker-lock.js';
import { FairLaneSlots } from '../src/autoapply/lane-slots.js';
import { AutoaplyQueueManager } from '../src/autoapply/autoaply.js';
import { BatchBoundaryHotReloadDetector } from '../src/autoapply/hot-reload-detector.js';
import { AutoApplyRunner, type AutoApplyOptions } from '../src/autoapply/runner.js';
import { GroundedModel } from '../src/autoapply/grounded-model.js';
import { CatalogueIntake, HOURLY_CATALOGUE_URL } from '../src/autoapply/intake.js';
import { preflightJob, isAtsRootUrl, isSupportedDirectAtsJobUrl, type PreflightResult } from '../src/autoapply/preflight.js';
import { INDIA } from '../src/config.js';
import { isServiceCompany, locationMatches } from '../src/filter.js';
import { canonicalRequisition, canonicalEmployerKey } from '../src/autoapply/identity.js';
import { loadProfile } from '../src/autoapply/profile.js';
import { mailboxFromEnvironment } from '../src/autoapply/mailbox.js';
import { ensureCaptchaSolverRunning, lastCaptchaGap } from '../src/autoapply/captcha.js';
import { CredentialVault } from '../src/autoapply/vault.js';
import type { AutoaplyJobItem, BotRunReport } from '../src/autoapply/types.js';
import { fetchYcHiringCompanies, fetchHnWhoIsHiringLeads, probeStartupAts } from '../src/sources/yc-hn-discovery.js';
import { fetchLinkedInLastHourJobs, matchLinkedInJobToCompany, getCompanyAtsUrl, appendCompanyRegistry, enrichLinkedInGuestJobDetail } from '../src/sources/linkedin-guest.js';
import { resolveEmployerDomain, findFreeCompanyLeads, generateColdOutreachDraft, recordOutreachLead } from '../src/leads/free-email-finder.js';
import { isHostReadyForRequest, markHostOutcome, interleaveJobsByProvider, getRateLimitKey, recordClusterOutcome, extractWorkdayCluster } from '../src/autoapply/session-pool.js';
import { reserveTenantRequest, recordTenantHttpOutcome } from '../src/autoapply/tenant-rate-limiter.js';
import { AtsEgressGate } from '../src/autoapply/guardrails/ats-rate-limiter.js';
import { detectAtsForUrl } from '../src/autoapply/browser-launcher.js';
import { assertSufficientDiskSpace, checkAndPruneDiskSpace } from '../src/autoapply/guardrails/disk-guard.js';
import { checkJobUrlLiveness, sweepBatchLiveness } from '../src/autoapply/guardrails/liveness-sweeper.js';
import {
  computeOvernightLaneCount,
  DEFAULT_OVERNIGHT_CONFIG,
  getAvailableRamMb,
  OvernightSafetyGuard,
  parseAllowedOvernightAtsSet,
  parseDisabledAtsSet,
  writeOvernightDigest,
  writeOvernightHeartbeat,
  type OvernightSummary,
} from '../src/autoapply/overnight/overnight-controller.js';
import { getProviderTimeoutConfig, JobActivityWatchdog, MAX_ADAPTIVE_ATTEMPT_MS } from '../src/autoapply/watchdog-timer.js';
import { generateParkIssuesScoreboard } from '../src/autoapply/park-telemetry.js';
import { buildTailoredResumePair } from '../src/resume/deterministic-builder.js';
import { appendJobRunHistory } from '../src/autoapply/run-history.js';
import { gatePreForkRam } from '../src/autoapply/ram-and-pacing.js';
import { isCaptchaSidecarEnabled } from '../src/autoapply/captcha.js';
import {
  isStrictlyIsolatedTenant,
  isEligibleEngineeringRoleTitle,
  computeJobPriorityScore,
  normalizeCompanyRoleSignature,
  isAlreadyAppliedSameCompanyRoleWithin30Days,
} from '../src/autoapply/priority-scheduler.js';
import {
  cleanStaleChromiumProfileLocks,
  recoverPowerOffAndNetOffJobs,
  isOfflineDinoOrNetworkError,
  waitUntilNetworkOnline,
} from '../src/autoapply/power-net-recovery.js';
import { startDashboardServer } from './dashboard-server.js';
import { filterUnattemptedJobs, recordAttemptedJob } from '../src/autoapply/attempted-registry.js';
import { scrubBrowserProfileCaches } from '../src/autoapply/ram-and-pacing.js';
import { syncGitHubActionsPillars } from './sync-github-actions-pillars.js';
import { ContinuousRamAndHealthWatchdog, check30MinZeroFillDroughtAndAutoHeal, ActiveJobRegistry, reapOrphanedAutomationBrowsers } from '../src/autoapply/health-and-ram-watchdog.js';
import { syncInboxLifecycleEvents } from '../src/autoapply/inbox-lifecycle-tracker.js';
import { selectDiversifiedMultiLaneChunk } from './run-overnight-marathon.js';
import { backgroundHarvestPromise, countFastAtsEmployerBreadth, requestFastAtsReplenishment } from './harvest-fast-ats-jobs.js';
import * as nodeChildProcess from 'node:child_process';
import {
  AttemptDeadline,
  AttemptTimeoutError,
  runStepWithDeadline,
  runWithHardTimeout,
  evaluateAttemptEvidence,
} from '../src/autoapply/attempt-deadline.js';

const STOP_FLAG_PATH = path.resolve('state/autoapply/portal-review/STOP_AUTOAPPLY.flag');

export interface ActiveJobContext {
  id: string;
  attemptId?: string;
  company: string;
  jobUrl: string;
  sessionDir: string;
  runner?: AutoApplyRunner;
  startedAt: number;
  status?: 'starting' | 'running' | 'completed' | 'fatal_reviewed';
}

export function partitionJobsIntoProviderLanes<T extends { url?: string; jobUrl?: string; provider?: string; externalJobId?: string }>(jobs: T[]): Record<string, T[]> {
  const lanes: Record<string, T[]> = {
    greenhouse: [],
    ashby: [],
    lever: [],
    workday: [],
    smartrecruiters: [],
    other: [],
  };
  for (const job of jobs) {
    const rawUrl = (job as any).jobUrl || (job as any).url || '';
    if (!rawUrl || !isSupportedDirectAtsJobUrl(rawUrl)) {
      continue; // Filter out generic/unknown non-direct ATS URLs completely!
    }
    const u = rawUrl.toLowerCase();
    const provider = (job as any).provider?.toLowerCase() || canonicalRequisition(rawUrl, (job as any).externalJobId)?.provider?.toLowerCase() || '';
    if (u.includes('greenhouse.io') || u.includes('gh_jid=') || provider === 'greenhouse') lanes.greenhouse!.push(job);
    else if (u.includes('ashbyhq.com') || provider === 'ashby') lanes.ashby!.push(job);
    else if (u.includes('lever.co') || provider === 'lever' || u.includes('workable.com') || provider === 'workable') lanes.lever!.push(job);
    else if (u.includes('smartrecruiters.com') || provider === 'smartrecruiters') lanes.smartrecruiters!.push(job);
    else if (u.includes('myworkdayjobs.com') || provider === 'workday') lanes.workday!.push(job);
    else lanes.other!.push(job);
  }
  return lanes;
}

export function createExecutionLanes<T extends { url?: string; jobUrl?: string; provider?: string; externalJobId?: string }>(
  jobs: T[],
  maxLanes = 4
): Record<string, T[]> {
  const baseLanes = partitionJobsIntoProviderLanes(jobs);
  if (maxLanes <= 1) return baseLanes;

  const activeKeys = (Object.keys(baseLanes) as Array<keyof typeof baseLanes>).filter(
    k => (baseLanes[k]?.length ?? 0) > 0
  );
  if (activeKeys.length === 0 || activeKeys.length >= maxLanes) {
    return baseLanes;
  }

  const executionLanes: Record<string, T[]> = {};
  let availableSlots = maxLanes;
  const sortedKeys = [...activeKeys].sort(
    (a, b) => (baseLanes[b]?.length ?? 0) - (baseLanes[a]?.length ?? 0)
  );

  const slotsPerProvider = new Map<keyof typeof baseLanes, number>();
  for (const key of sortedKeys) {
    slotsPerProvider.set(key, 1);
    availableSlots--;
  }

  while (availableSlots > 0) {
    let assigned = false;
    for (const key of sortedKeys) {
      const jobCount = baseLanes[key]?.length ?? 0;
      const currentSlots = slotsPerProvider.get(key) || 1;
      if (jobCount > currentSlots && availableSlots > 0) {
        slotsPerProvider.set(key, currentSlots + 1);
        availableSlots--;
        assigned = true;
      }
    }
    if (!assigned) break;
  }

  for (const key of activeKeys) {
    const providerJobs = baseLanes[key] || [];
    const slots = slotsPerProvider.get(key) || 1;
    if (slots <= 1 || providerJobs.length <= 1) {
      executionLanes[key] = providerJobs;
    } else {
      for (let i = 0; i < slots; i++) {
        executionLanes[`${key}-${i + 1}`] = [];
      }
      providerJobs.forEach((job, idx) => {
        const subKey = `${key}-${(idx % slots) + 1}`;
        executionLanes[subKey]!.push(job);
      });
    }
  }

  return executionLanes;
}

/**
 * Reads the runner's last on-disk fill progress. A hard timeout aborts the
 * drain's await, not the runner, so the synthetic timeout report would
 * otherwise claim zero filled fields after a fully filled form.
 */
export function readPartialRunnerReport(sessionDir: string, expected?: { jobId: string; url: string; startedAt: number }): {
  fieldsFound?: number;
  fieldsFilled?: number;
  unmappedFields?: number;
  unmappedRequiredFields?: number;
  validationErrors?: number;
  stepsTraversed?: number;
  actions?: BotRunReport['actions'];
  logs?: string[];
  setupMs?: number;
  navigationMs?: number;
  authMs?: number;
  formEntryMs?: number;
  fillMs?: number;
  validationMs?: number;
  lastVerifiedProgress?: string;
  phaseOfFailure?: string;
  currentPhase?: string;
} | undefined {
  try {
    const partialPath = path.join(sessionDir, 'partial-report.json');
    if (!fs.existsSync(partialPath)) return undefined;
    const parsed = JSON.parse(fs.readFileSync(partialPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return undefined;
    if (expected && (parsed.jobId !== expected.jobId || parsed.applicationUrl !== expected.url || !Number.isFinite(Date.parse(parsed.updatedAt)) || Date.parse(parsed.updatedAt) < expected.startedAt)) return undefined;
    return {
      fieldsFound: Number(parsed.fieldsFound) || 0,
      fieldsFilled: Number(parsed.fieldsFilled) || 0,
      unmappedFields: Number(parsed.unmappedFields) || 0,
      stepsTraversed: Number(parsed.stepsTraversed) || 0,
      actions: Array.isArray(parsed.actions) ? parsed.actions : [],
      logs: Array.isArray(parsed.logs) ? parsed.logs.filter((line: unknown) => typeof line === 'string') : [],
      setupMs: Number(parsed.setupMs) || 0,
      navigationMs: Number(parsed.navigationMs) || 0,
      authMs: Number(parsed.authMs) || 0,
      formEntryMs: Number(parsed.formEntryMs) || 0,
      fillMs: Number(parsed.fillMs) || 0,
      validationMs: Number(parsed.validationMs) || 0,
      lastVerifiedProgress: typeof parsed.lastVerifiedProgress === 'string' ? parsed.lastVerifiedProgress : undefined,
      phaseOfFailure: typeof parsed.currentPhase === 'string' ? parsed.currentPhase : (typeof parsed.phaseOfFailure === 'string' ? parsed.phaseOfFailure : undefined),
    };
  } catch {
    return undefined;
  }
}

// Re-export attempt deadline helper functions
export {
  runWithHardTimeout,
  AttemptDeadline,
  AttemptTimeoutError,
  runStepWithDeadline,
  evaluateAttemptEvidence,
};

export { isHostReadyForRequest, markHostOutcome, interleaveJobsByProvider };

interface WorkerLockInfo {
  pid: number;
  startedAt: string;
}

/** T6: row-level selection accounting for the drain. One JSONL line per skipped
 *  row with its rule and id, appended next to the gate counts so a two-ATS
 *  queue reconciles across both selectors. */
function drainSelectionAccounting(rule: string, jobId: string): void {
  try {
    fs.appendFileSync(path.resolve('out/selection-accounting.jsonl'), JSON.stringify({ at: new Date().toISOString(), stage: 'drain-selection', rule, jobId }) + '\n', 'utf8');
  } catch { /* accounting never breaks selection */ }
}

export function isPidRunningNode(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
  } catch (error: any) {
    return error?.code !== 'ESRCH';
  }
  if (process.platform === 'win32') {
    try {
      const out = execSync(`tasklist /FI "PID eq ${pid}" /FO CSV /NH`, {
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).toLowerCase();
      if (out.includes('node.exe') || out.includes('"node"')) return true;
      if (out.includes('no tasks are running')) return false;
      return false;
    } catch {
      return true; // A live PID with unavailable identity information is not a stale lock.
    }
  } else {
    return true;
  }
}

export function acquireLock(lockPath: string): boolean {
  return acquireWorkerLock(lockPath, isPidRunningNode);
}

export function releaseLock(lockPath: string): void {
  releaseWorkerLock(lockPath);
}

export function resetEligiblePausedJobs(dbPath: string, maxRows = 60): number {
  // SAFE_TRANSIENT_AUTO_REQUEUE_V2: strictly zero-submit-attempt, non-ambiguous transient recovery
  if (!fs.existsSync(dbPath)) return 0;
  const db = new DatabaseSync(dbPath);
  try {
    const candRow = db.prepare("SELECT value FROM metadata WHERE key = 'candidate' LIMIT 1").get() as { value?: string } | undefined;
    const candidateFilterSql = candRow?.value ? 'candidate_id = ? AND ' : '';
    const sql = `
      UPDATE applications
      SET status = 'queued', payload = json_set(payload, '$.status', 'queued',
        '$.retryCount', COALESCE(json_extract(payload, '$.retryCount'), json_extract(payload, '$.retry_count'), 0) + 1)
      WHERE rowid IN (
        SELECT rowid FROM applications
        WHERE ${candidateFilterSql}status IN ('failed', 'paused_for_review')
          AND COALESCE(json_extract(payload, '$.retryCount'), json_extract(payload, '$.retry_count'), 0) < 2
          AND json_extract(payload, '$.receipt') IS NULL
          AND COALESCE(json_extract(payload, '$.receiptVerified'), 0) = 0
          AND COALESCE(json_extract(payload, '$.submissionAttempted'), 0) = 0
          AND COALESCE(json_extract(payload, '$.submission.phase'), '') NOT IN ('clicked', 'dispatched', 'confirmed')
          AND COALESCE(json_extract(payload, '$.reasonCode'), '') <> 'AMBIGUOUS_DISPATCH'
          AND LOWER(COALESCE(last_error, '') || ' ' || COALESCE(json_extract(payload, '$.reason'), '') || ' ' || COALESCE(json_extract(payload, '$.error'), '')) NOT LIKE '%ambiguous%'
          AND LOWER(COALESCE(last_error, '') || ' ' || COALESCE(json_extract(payload, '$.reason'), '') || ' ' || COALESCE(json_extract(payload, '$.error'), '')) NOT LIKE '%unconfirmed%'
          AND LOWER(COALESCE(last_error, '') || ' ' || COALESCE(json_extract(payload, '$.reason'), '') || ' ' || COALESCE(json_extract(payload, '$.error'), '')) NOT LIKE '%submit clicked%'
          AND LOWER(COALESCE(last_error, '') || ' ' || COALESCE(json_extract(payload, '$.reason'), '') || ' ' || COALESCE(json_extract(payload, '$.error'), '')) NOT LIKE '%receipt%'
          AND LOWER(COALESCE(last_error, '') || ' ' || COALESCE(json_extract(payload, '$.reason'), '') || ' ' || COALESCE(json_extract(payload, '$.error'), '')) NOT LIKE '%closed%'
          AND (
            (status = 'failed' AND (
              LOWER(COALESCE(last_error, '') || ' ' || COALESCE(json_extract(payload, '$.reason'), '') || ' ' || COALESCE(json_extract(payload, '$.error'), '')) LIKE '%browsertype.launch%'
              OR LOWER(COALESCE(last_error, '') || ' ' || COALESCE(json_extract(payload, '$.reason'), '') || ' ' || COALESCE(json_extract(payload, '$.error'), '')) LIKE '%launchpersistentcontext%'
              OR LOWER(COALESCE(last_error, '') || ' ' || COALESCE(json_extract(payload, '$.reason'), '') || ' ' || COALESCE(json_extract(payload, '$.error'), '')) LIKE '%safe to retry%'
              OR LOWER(COALESCE(last_error, '') || ' ' || COALESCE(json_extract(payload, '$.reason'), '') || ' ' || COALESCE(json_extract(payload, '$.error'), '')) LIKE '%timed out%'
            ))
            OR (status = 'paused_for_review' AND LOWER(COALESCE(last_error, '') || ' ' || COALESCE(json_extract(payload, '$.reason'), '')) LIKE '%solver_unreachable%')
          )
        LIMIT ?
      )
    `;
    const result = candRow?.value ? db.prepare(sql).run(candRow.value, maxRows) : db.prepare(sql).run(maxRows);
    return Number(result.changes);
  } finally { db.close(); }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const values = new Map<string, string>();
  const flags = new Set<string>();

  const valueFlagNames = ['--profile', '--state', '--max-jobs', '--max-cycles', '--time-budget', '--time-budget-minutes', '--catalog-url', '--lanes', '--hours'];
  for (let i = 0; i < args.length; i++) {
    const rawArg = args[i]!;
    const eqIdx = rawArg.indexOf('=');
    if (eqIdx > 0) {
      const eqKey = rawArg.slice(0, eqIdx);
      if (valueFlagNames.includes(eqKey)) {
        values.set(eqKey, rawArg.slice(eqIdx + 1));
        continue;
      }
    }
    const key = rawArg;
    if (['--submit', '--headless', '--skip-sync', '--force-sync', '--once', '--dry-run', '--no-submit', '--overnight'].includes(key)) {
      flags.add(key);
    } else if (
      valueFlagNames.includes(key) &&
      args[i + 1] &&
      !args[i + 1]!.startsWith('--')
    ) {
      values.set(key, args[++i]!);
    }
  }

  const rawProfileArg = values.get('--profile');
  const profilePath = path.resolve(
    !rawProfileArg || rawProfileArg === 'autoapply'
      ? 'state/autoapply/portal-review/candidate.json'
      : rawProfileArg
  );
  const stateDir = path.resolve(values.get('--state') || 'state/autoapply/portal-review');
  // Ticket GEN-479.1: Default submit = true unless explicitly running dry-run or no-submit
  const shouldSubmit = !process.argv.includes('--dry-run') && !process.argv.includes('--no-submit');
  const headless = true;
  const maxJobs = values.has('--max-jobs') ? parseInt(values.get('--max-jobs')!, 10) : 60;
  const maxCycles = values.has('--max-cycles') ? parseInt(values.get('--max-cycles')!, 10) : Infinity;
  const timeBudgetMinutes = values.has('--time-budget-minutes')
    ? parseInt(values.get('--time-budget-minutes')!, 10)
    : values.has('--time-budget')
      ? parseInt(values.get('--time-budget')!, 10)
      : 50;
  const isOvernight = flags.has('--overnight') || process.env.OVERNIGHT_MODE === '1';
  const skipSync = flags.has('--skip-sync') || isOvernight || process.env.OVERNIGHT_SKIP_SYNC === '1';
  const forceSync = flags.has('--force-sync');
  const overnightHoursRaw = Number(values.get('--hours') || process.env.OVERNIGHT_HOURS || DEFAULT_OVERNIGHT_CONFIG.durationHours);
  const overnightHours = Number.isFinite(overnightHoursRaw) && overnightHoursRaw > 0 ? overnightHoursRaw : DEFAULT_OVERNIGHT_CONFIG.durationHours;
  const shiftStartedAtIso = new Date().toISOString();
  const shiftStartedMs = Date.now();
  const overnightEndsAtMs = isOvernight ? shiftStartedMs + overnightHours * 3_600_000 : Infinity;
  const disabledAts = parseDisabledAtsSet();
  const allowedOvernightAts = isOvernight ? parseAllowedOvernightAtsSet() : null;
  const overnightGuard = new OvernightSafetyGuard();
  const overnightFlushEveryN = Math.max(1, Number(process.env.OVERNIGHT_FLUSH_EVERY_N || 5));
  let overnightHaltedReason: string | null = null;
  const overnightTracker = {
    preFlightClosedPruned: 0,
    attempted: 0,
    applied: 0,
    pausedHumanOnly: 0,
    deferredCaptcha: 0,
    failedValidation: 0,
    failedTimeout: 0,
    llmCalls: 0,
    llmCacheHits: 0,
    llmProvider: null as string | null,
    completedSinceFlush: 0,
    minAvailableRamMb: getAvailableRamMb(),
    appliedJobs: [] as OvernightSummary['appliedJobs'],
    humanQuestions: new Map<string, number>(),
    errorCounts: new Map<string, number>(),
  };
  const flushOvernightReport = () => {
    if (!isOvernight) return;
    try {
      const eligibleDenominator = Math.max(1, overnightTracker.attempted - overnightTracker.deferredCaptcha - overnightTracker.pausedHumanOnly);
      const netRate = Number(((overnightTracker.applied / eligibleDenominator) * 100).toFixed(1));
      const topHumanOnlyQuestions = [...overnightTracker.humanQuestions.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 15)
        .map(([question, count]) => ({ question, count }));
      const topErrors = [...overnightTracker.errorCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([reason, count]) => ({ reason, count }));
      const health = overnightGuard.getHealthState();
      writeOvernightDigest({
        startedAt: shiftStartedAtIso,
        endedAt: new Date().toISOString(),
        durationMinutes: Math.max(1, Math.round((Date.now() - shiftStartedMs) / 60_000)),
        preFlightClosedPruned: overnightTracker.preFlightClosedPruned,
        attempted: overnightTracker.attempted,
        applied: overnightTracker.applied,
        netEligibleSubmitRatePct: netRate,
        pausedHumanOnly: overnightTracker.pausedHumanOnly,
        deferredCaptcha: overnightTracker.deferredCaptcha,
        failedValidation: overnightTracker.failedValidation,
        failedTimeout: overnightTracker.failedTimeout,
        llmCalls: overnightTracker.llmCalls,
        llmCacheHits: overnightTracker.llmCacheHits,
        llmProvider: overnightTracker.llmProvider,
        minAvailableRamMb: overnightTracker.minAvailableRamMb,
        haltedReason: overnightHaltedReason,
        shedAts: health.quarantinedAtsForShift,
        appliedJobs: overnightTracker.appliedJobs,
        topHumanOnlyQuestions,
        topErrors,
      });
      writeOvernightHeartbeat({
        ...health,
        attempted: overnightTracker.attempted,
        applied: overnightTracker.applied,
        llmCalls: overnightTracker.llmCalls,
        llmCacheHits: overnightTracker.llmCacheHits,
      });
      console.log(`[OVERNIGHT] Morning report saved to ${DEFAULT_OVERNIGHT_CONFIG.reportPath}`);
    } catch (err) {
      console.warn('[OVERNIGHT] Failed writing overnight digest:', err instanceof Error ? err.message : String(err));
    }
  };
  // Phase A keeps its own timestamp: the pillar sync used to rewrite the shared
  // file, which made the next cycle skip a Phase A that had actually run.
  const discoveryCachePath = path.join(stateDir, 'last-phase-a-sync.json');

  const rawLanes = values.get('--lanes') || process.env.AUTOAPPLY_LANES || process.env.LANES;
  let configuredLanes = rawLanes ? Math.max(1, Math.min(8, parseInt(rawLanes, 10))) : undefined;
  if (!configuredLanes && isOvernight) {
    const scaled = computeOvernightLaneCount(DEFAULT_OVERNIGHT_CONFIG);
    configuredLanes = scaled.lanes;
    overnightTracker.minAvailableRamMb = Math.min(overnightTracker.minAvailableRamMb, scaled.availableRamMb);
  }
  if (!configuredLanes) {
    for (const checkFile of [path.join(stateDir, 'lanes.json'), path.resolve('state/autoapply/lanes.json')]) {
      try {
        if (fs.existsSync(checkFile)) {
          const parsed = JSON.parse(fs.readFileSync(checkFile, 'utf8'));
          const l = Number(parsed?.lanes || parsed?.recommendedLaneCount);
          if (Number.isInteger(l) && l > 0) {
            configuredLanes = Math.max(1, Math.min(8, l));
            break;
          }
        }
      } catch {}
    }
  }
  if (configuredLanes) {
    process.env.AUTOAPPLY_LANES = String(configuredLanes);
    console.log(`[DRAIN] Active configured lane count: ${configuredLanes}`);
  }

  if (!Number.isInteger(maxJobs) || maxJobs < 1 || !Number.isFinite(timeBudgetMinutes) || timeBudgetMinutes <= 0) {
    throw new Error('Job count and time budget must be positive numbers');
  }
  if (isStopRequested(stateDir)) return;
  const lockPath = path.join(stateDir, 'worker.lock');
  if (!acquireLock(lockPath)) return;
  process.once('exit', () => releaseLock(lockPath));
  const ramWatchdog = new ContinuousRamAndHealthWatchdog(45_000);
  ramWatchdog.start();
  // Browsers left behind by killed runner processes are pure RAM loss and the
  // reason the drain keeps getting clamped to one lane.
  reapOrphanedAutomationBrowsers();
  const dashboard = startDashboardServer(4321);
  (dashboard as any)?.unref?.();
  let stopRequested = false;
  const stopping = () => stopRequested || Boolean(overnightHaltedReason) || isStopRequested(stateDir) || Date.now() >= overnightEndsAtMs;
  const requestStop = () => { stopRequested = true; };
  const onHangup = () => { if (isStopRequested(stateDir)) requestStop(); };
  process.on('SIGINT', requestStop);
  process.on('SIGTERM', requestStop);
  process.on('SIGHUP', onHangup);

  const hotReload = new BatchBoundaryHotReloadDetector();

  if (process.platform === 'win32') {
    const dTemp = path.resolve('out/test-temp');
    try { fs.mkdirSync(dTemp, { recursive: true }); } catch {}
    process.env.TEMP = dTemp;
    process.env.TMP = dTemp;
  }

  try {
    process.loadEnvFile();
  } catch {}
  const sharedGroundedModel = new GroundedModel();
  console.log(`[DRAIN] GroundedModel cache initialized (${sharedGroundedModel.diagnostics().map(d => d.provider).join(', ') || 'no external providers configured'}).`);

  // HYDRATED_CANONICAL_PROFILE_V2: ensure candidate.json employment/demographics/workAuth/qaBank aliases are always hydrated
  const loadedProfile: any = loadProfile(profilePath);
  const toBool = (v: unknown): boolean | undefined => {
    if (typeof v === 'boolean') return v;
    if (typeof v === 'string') {
      if (/^(?:yes|true|y|1)$/i.test(v.trim())) return true;
      if (/^(?:no|false|n|0)$/i.test(v.trim())) return false;
    }
    return undefined;
  };
  const toNum = (v: unknown): number | undefined => {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
    if (typeof v === 'string') {
      const cleaned = v.replace(/[^0-9.]/g, '');
      const n = Number(cleaned);
      if (cleaned && Number.isFinite(n) && n >= 0) return n;
    }
    return undefined;
  };
  const rawWa = loadedProfile.workAuthorization || {};
  const rawEmp = loadedProfile.employment || {};
  const rawDemo = loadedProfile.demographics || {};
  const rawQa = loadedProfile.qaBank || {};
  const hydratedAuthIn = toBool(rawWa.authorizedInCountry) ?? toBool(rawWa.authorizedToWorkInIndia) ?? toBool(rawWa.legallyAuthorized);
  const hydratedSponsorIn = toBool(rawWa.requiresSponsorshipNowOrFuture) ?? toBool(rawWa.requiresSponsorshipInIndia) ?? toBool(rawWa.requiresSponsorship);
  const hydratedAuthUs = toBool(rawWa.authorizedToWorkInUS);
  const hydratedSponsorUs = toBool(rawWa.requiresSponsorshipInUS);
  const hydratedFormerEmp = toBool(rawWa.formerEmployee) ?? toBool(rawEmp.previouslyEmployedAtCompany) ?? toBool(rawQa['Have you previously worked for this company?']);
  const hydratedNonCompete = toBool(rawWa.hasNonCompete) ?? toBool(rawEmp.hasNonCompete);
  const hydratedFelony = toBool(rawWa.felonyConviction) ?? toBool(rawQa['Have you ever been convicted of a felony?']);
  const hydratedRelatives = toBool(loadedProfile.declarations?.relativesAtCompany) ?? toBool(rawQa['Do you have any relatives working at this company?']);
  const hydratedGovOfficial = toBool(loadedProfile.declarations?.governmentOfficial) ?? toBool(rawQa['Are you a former government official?']);
  const hydratedBgCheck = toBool(loadedProfile.declarations?.backgroundCheckConsent) ?? toBool(rawEmp.consentToBackgroundCheck) ?? toBool(rawQa['Do you consent to background check?']);
  const hydratedPrivacy = toBool(loadedProfile.recruitmentPrivacyConsent) ?? true;
  const hydratedExpInr = toNum(loadedProfile.professional?.expectedSalary) ?? toNum(rawEmp.expectedSalaryINR) ?? toNum(rawEmp.expectedSalary);
  const hydratedCurInr = toNum(loadedProfile.professional?.currentSalary) ?? toNum(rawEmp.currentSalaryINR) ?? toNum(rawEmp.currentSalary);
  const hydratedExpUsd = toNum(loadedProfile.confirmedFacts?.expectedAnnualUSD) ?? toNum(rawEmp.expectedSalaryUSD);
  const hydratedByCountry: Record<string, { authorizedInCountry?: boolean; requiresSponsorshipNowOrFuture?: boolean }> = {
    ...(loadedProfile.workAuthorizationByCountry || {}),
  };
  if (!hydratedByCountry.India && (hydratedAuthIn !== undefined || hydratedSponsorIn !== undefined)) {
    hydratedByCountry.India = {
      ...(hydratedAuthIn !== undefined ? { authorizedInCountry: hydratedAuthIn } : {}),
      ...(hydratedSponsorIn !== undefined ? { requiresSponsorshipNowOrFuture: hydratedSponsorIn } : {}),
    };
  }
  if (!hydratedByCountry['United States'] && (hydratedAuthUs !== undefined || hydratedSponsorUs !== undefined)) {
    hydratedByCountry['United States'] = {
      ...(hydratedAuthUs !== undefined ? { authorizedInCountry: hydratedAuthUs } : {}),
      ...(hydratedSponsorUs !== undefined ? { requiresSponsorshipNowOrFuture: hydratedSponsorUs } : {}),
    };
  }
  const profile: ReturnType<typeof loadProfile> = {
    ...loadedProfile,
    adult: toBool(loadedProfile.adult) ?? toBool(rawEmp.over18) ?? toBool(rawQa['Are you 18 years or older?']),
    recruitmentPrivacyConsent: hydratedPrivacy,
    personal: loadedProfile.personal || {},
    professional: {
      ...(loadedProfile.professional || {}),
      currentCompany: loadedProfile.professional?.currentCompany || rawEmp.currentCompany || '',
      currentTitle: loadedProfile.professional?.currentTitle || rawEmp.currentTitle || '',
      totalYearsExperience: toNum(loadedProfile.professional?.totalYearsExperience) ?? toNum(rawEmp.yearsOfExperience) ?? toNum(loadedProfile.experienceYears) ?? 1,
      noticePeriodDays: toNum(loadedProfile.professional?.noticePeriodDays) ?? toNum(rawEmp.noticePeriodDays) ?? 0,
      willingToRelocate: toBool(loadedProfile.professional?.willingToRelocate) ?? toBool(rawEmp.openToRelocation) ?? true,
      workPreference: loadedProfile.professional?.workPreference || 'hybrid',
      ...(hydratedExpInr !== undefined ? { expectedSalary: hydratedExpInr } : {}),
      ...(hydratedCurInr !== undefined ? { currentSalary: hydratedCurInr } : {}),
      salaryCurrency: loadedProfile.professional?.salaryCurrency || 'INR',
    },
    workAuthorization: {
      ...rawWa,
      ...(hydratedAuthIn !== undefined ? { authorizedInCountry: hydratedAuthIn } : {}),
      ...(hydratedSponsorIn !== undefined ? { requiresSponsorshipNowOrFuture: hydratedSponsorIn } : {}),
      ...(hydratedFormerEmp !== undefined ? { formerEmployee: hydratedFormerEmp } : {}),
      ...(hydratedNonCompete !== undefined ? { hasNonCompete: hydratedNonCompete } : {}),
      ...(hydratedFelony !== undefined ? { felonyConviction: hydratedFelony } : {}),
    },
    workAuthorizationByCountry: hydratedByCountry,
    eeo: {
      ...rawDemo,
      ...(loadedProfile.eeo || {}),
      gender: loadedProfile.eeo?.gender || rawDemo.gender || loadedProfile.personal?.gender,
      raceOrEthnicity: loadedProfile.eeo?.raceOrEthnicity || rawDemo.raceEthnicity,
      veteranStatus: loadedProfile.eeo?.veteranStatus || rawDemo.veteranStatus,
      disabilityStatus: loadedProfile.eeo?.disabilityStatus || rawDemo.disabilityStatus,
      ...((toBool(loadedProfile.eeo?.isHispanicLatino) ?? toBool(rawDemo.hispanicOrLatino)) !== undefined ? { isHispanicLatino: toBool(loadedProfile.eeo?.isHispanicLatino) ?? toBool(rawDemo.hispanicOrLatino) } : {}),
    },
    declarations: {
      ...(loadedProfile.declarations || {}),
      termsAndAccuracyConsent: toBool(loadedProfile.declarations?.termsAndAccuracyConsent) ?? hydratedPrivacy,
      ...(hydratedBgCheck !== undefined ? { backgroundCheckConsent: hydratedBgCheck } : {}),
      ...(hydratedRelatives !== undefined ? { relativesAtCompany: hydratedRelatives } : {}),
      ...(hydratedGovOfficial !== undefined ? { governmentOfficial: hydratedGovOfficial } : {}),
    },
    referralSources: loadedProfile.referralSources || loadedProfile.sourcePreferences || ['LinkedIn', 'Company Website', 'Job Board'],
    experience: loadedProfile.experience || loadedProfile.workExperience || [],
    education: loadedProfile.education || [],
    skills: loadedProfile.skills || [],
    confirmedFacts: {
      ...(loadedProfile.confirmedFacts || {}),
      ...(hydratedExpInr !== undefined ? { expectedCtcInr: hydratedExpInr } : {}),
      ...(hydratedCurInr !== undefined ? { lastAnnualPayINR: hydratedCurInr } : {}),
      ...(hydratedExpUsd !== undefined ? { expectedAnnualUSD: hydratedExpUsd } : {}),
      ...(hydratedRelatives === false ? { relativesAtEmployer: 'No' } : {}),
    },
  };
  const candidateId = createHash('sha256').update(profile.personal.email.trim().toLowerCase()).digest('hex').slice(0, 20);
  const dbPath = path.join(stateDir, 'queue.sqlite');

  // GEN-53: Clean stale Chromium profile locks and recover power-off / net-off jobs
  const cleanedLocks = cleanStaleChromiumProfileLocks(stateDir);
  const recovery = recoverPowerOffAndNetOffJobs(dbPath);
  if (cleanedLocks > 0 || recovery.recoveredInFlight > 0 || recovery.recoveredNetOffDino > 0) {
    console.log(
      `[DRAIN] Startup recovery: cleaned ${cleanedLocks} profile locks, ` +
        `recovered ${recovery.recoveredInFlight} in-flight and ${recovery.recoveredNetOffDino} net-off dino jobs.`
    );
  }

  // Step 1: Re-queue eligible paused jobs
  const resetCount = resetEligiblePausedJobs(dbPath);
  if (resetCount > 0) {
    console.log(`[DRAIN] Reset ${resetCount} previously paused jobs back to queued for GEN-15 self-learning retry.`);
  }

  const queue = new AutoaplyQueueManager({
    statePath: dbPath,
    candidateId,
    infiniteMode: true,
  });

  // Track all active attempts in a Map scoped to main to handle multi-lane concurrency
  const activeAttempts = new Map<string, ActiveJobContext>();
  const pendingBrowserSetups = new WeakSet<AutoApplyRunner>();

  // Entrypoint-only supervisor-led fatal recovery:
  // Node guidance strictly rejects continuing loop after uncaughtException/unhandledRejection.
  // We freeze all runners synchronously, preserve in-flight review semantics for all active attempts,
  // execute bounded cleanup without async recovery, and exit with code 1.
  let isFatalRecovering = false;
  const fatalRecoveryHandler = (type: string, error: any) => {
    if (isFatalRecovering) return;
    isFatalRecovering = true;
    console.error(`[FATAL-RECOVERY] ${type} encountered: ${error?.stack || error}`);

    // 1. Freeze ALL runners synchronously before inspecting any evidence or awaiting cleanup
    for (const attempt of activeAttempts.values()) {
      try {
        attempt.runner?.abort();
      } catch {}
      attempt.status = 'fatal_reviewed';
    }

    // 2. Conservative review for ALL in-flight active attempts
    for (const attempt of activeAttempts.values()) {
      const { id, company, sessionDir, jobUrl } = attempt;
      let cpReport: any = null;
      let cpReadable = false;
      let cpMissing = false;
      try {
        const cpFile = path.join(sessionDir, 'checkpoint.json');
        if (fs.existsSync(cpFile)) {
          const raw = fs.readFileSync(cpFile, 'utf8');
          const saved = JSON.parse(raw);
          cpReport = saved?.report;
          cpReadable = !!cpReport && typeof cpReport === 'object' && saved.applicationUrl === jobUrl;
        } else {
          cpMissing = true;
        }
      } catch {
        cpReadable = false;
      }

      let hasSubmitEvents = false;
      try {
        hasSubmitEvents = !!queue.submissionClickAt(id);
      } catch {}

      const assessment = evaluateAttemptEvidence({
        checkpointReport: cpReport,
        isCheckpointReadable: cpReadable,
        isCheckpointMissing: cpMissing,
        hasPersistedSubmitEvents: hasSubmitEvents,
      });

      try {
        if (assessment.isConfirmedReceipt && assessment.receipt) {
          console.error(`[FATAL-RECOVERY] In-flight job ${id} (${company}) has confirmed receipt; preserving applied.`);
          queue.markApplied(id, assessment.receipt as any);
        } else if (assessment.isAmbiguous) {
          console.error(`[FATAL-RECOVERY] In-flight job ${id} (${company}) outcome ambiguous / submit dispatched / corrupt checkpoint; preserving review semantics (paused_for_review).`);
          queue.pauseForReview(id, 'Fatal worker crash during execution; ambiguous outcome, verify employer receipt before retrying');
        } else {
          console.error(`[FATAL-RECOVERY] In-flight job ${id} (${company}) had trustworthy evidence of no submit; marking failed for supervisor retry.`);
          queue.markFailed(id, `Fatal worker crash (${type}): ${error?.message || 'unknown error'}`);
        }
      } catch (qErr) {
        console.error(`[FATAL-RECOVERY] Failed to record queue status for ${id}:`, qErr);
      }
    }

    // Never yield into normal job continuations after an uncaught exception.
    for (const attempt of activeAttempts.values()) void attempt.runner?.close().catch(() => {});

    try {
      queue.close();
    } catch {}

    // Do not release worker lock before process actually stops; process.once('exit') / OS handles it on exit
    console.error(`[FATAL-RECOVERY] Exiting worker process with code 1 for immortal supervisor recovery.`);
    process.exit(1);
  };

  const onUncaughtException = (err: any) => { void fatalRecoveryHandler('uncaughtException', err); };
  const onUnhandledRejection = (reason: any) => { void fatalRecoveryHandler('unhandledRejection', reason); };
  process.on('uncaughtException', onUncaughtException);
  process.on('unhandledRejection', onUnhandledRejection);

  const mailbox = mailboxFromEnvironment();
  const vault = new CredentialVault(path.join(stateDir, 'vault'));

  // Bring the free captcha sidecar up before the first challenge arrives only
  // when the operator explicitly opted in (ENABLE_CAPTCHA_SIDECAR=1); the
  // sidecar burned RAM chasing visual grids that never solved.
  if (isCaptchaSidecarEnabled()) {
    ensureCaptchaSolverRunning()
      .then(up => console.log(up ? '[CAPTCHA] Solver sidecar ready' : '[CAPTCHA] No solver sidecar configured or reachable'))
      .catch(() => {});
  } else {
    console.log('[CAPTCHA] Sidecar auto-launch disabled via DISABLE_CAPTCHA_SIDECAR=1.');
  }

  try {
    const countFastAtsQueued = (): number => {
      try {
        const dbCheck = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const rows = dbCheck.prepare(`SELECT normalized_url, json_extract(payload, '$.company') AS company, json_extract(payload, '$.title') AS title, json_extract(payload, '$.location') AS location FROM applications WHERE status = 'queued'`).all() as Array<{ normalized_url: string; company?: string; title?: string; location?: string }>;
          return countFastAtsEmployerBreadth(rows);
        } finally { dbCheck.close(); }
      } catch {
        return 0;
      }
    };

    let discoveryHasRun = false;
    const syncDiscovery = async () => {
      if (skipSync) return;
      // A duplicate-heavy queue must not suppress new employer discovery.
      if (countFastAtsQueued() < 30) {
        void requestFastAtsReplenishment(dbPath, ramWatchdog.getSnapshot().healthStatus === 'CRITICAL_RAM_RECOVERY');
      }

    // Phase A: Hourly Fresh Sync (fetch fresh postings from catalogue + YC/HN/LinkedIn)
    let shouldRunPhaseA = !skipSync;
    if (shouldRunPhaseA && !(forceSync && !discoveryHasRun) && fs.existsSync(discoveryCachePath)) {
      try {
        const cache = JSON.parse(fs.readFileSync(discoveryCachePath, 'utf8'));
        if (cache?.lastSyncAt) {
          const ageMs = Date.now() - new Date(cache.lastSyncAt).getTime();
          const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;
          if (ageMs < FIFTEEN_MINUTES_MS) {
            shouldRunPhaseA = false;
          }
        }
      } catch {}
    }

    if (shouldRunPhaseA) {
      discoveryHasRun = true;
      let ingestedCount = 0;
      try {
        const intake = new CatalogueIntake({
          source: values.get('--catalog-url') || HOURLY_CATALOGUE_URL,
          stateDir,
          queue,
          profile: () => profile,
        });
        const syncResult = await intake.poll(AbortSignal.timeout(30000));
        console.log(`[DRAIN] Fresh Sync: ${JSON.stringify(syncResult)}`);
        ingestedCount += (syncResult?.imported || 0);
      } catch (err: any) {
        console.warn(`[DRAIN] Fresh sync warning (continuing drain): ${err?.message || err}`);
      }

      // GEN-17 & GEN-18: Ingest fresh postings from YC, HN Who Is Hiring & LinkedIn Guest API
      try {
        const [ycLeads, hnLeads, linkedInJobs] = await Promise.allSettled([
          fetchYcHiringCompanies(),
          fetchHnWhoIsHiringLeads(),
          fetchLinkedInLastHourJobs(),
        ]);
        let freshDiscoveredCount = 0;
        const EXCLUDED_DISCOVERY = /stripe|avoca|ssctech|paypal/i;

        const allStartupLeads = [
          ...(ycLeads.status === 'fulfilled' ? ycLeads.value : []),
          ...(hnLeads.status === 'fulfilled' ? hnLeads.value : []),
        ];

        let probedCount = 0;
        for (const lead of allStartupLeads) {
          if (!lead.company || EXCLUDED_DISCOVERY.test(lead.company) || (lead.applyUrl && EXCLUDED_DISCOVERY.test(lead.applyUrl))) continue;
          let directAtsUrl = lead.applyUrl;
          const matched = matchLinkedInJobToCompany(lead.company);
          if (!matched && !directAtsUrl) {
            if (probedCount < 15) {
              const slug = (lead.domain ? lead.domain.split('.')[0] : lead.company.toLowerCase().replace(/[^a-z0-9-]/g, '')) || '';
              if (slug && slug.length >= 2) {
                probedCount++;
                const probe = await probeStartupAts(slug).catch(() => null);
                if (probe) {
                  appendCompanyRegistry({
                    name: lead.company,
                    ats: probe.ats,
                    industry: 'tech',
                    source: 'discovered',
                    token: slug,
                  });
                  directAtsUrl = probe.sampleJobUrl || probe.boardUrl;
                }
              }
            }
          } else if (matched) {
            const atsUrl = getCompanyAtsUrl(matched);
            if (atsUrl) directAtsUrl = atsUrl;
          }

          if (directAtsUrl && URL.canParse(directAtsUrl) && !EXCLUDED_DISCOVERY.test(directAtsUrl)) {
            try {
              const nowIso = new Date().toISOString();
              const hourlySrc = lead.source === 'yc_hiring_api' ? ('yc_hiring' as const) : ('hn_hiring' as const);
              const queuedItem = queue.enqueue({
                externalJobId: `${lead.source === 'yc_hiring_api' ? 'yc' : 'hn'}_${createHash('sha256').update(directAtsUrl).digest('hex').slice(0, 16)}`,
                title: lead.roleTitle,
                company: lead.company,
                jobUrl: directAtsUrl,
                location: lead.location,
                postedAt: '',
              });
              (queuedItem as any).isHourlyFresh = false;
              (queuedItem as any).discoveredAt = nowIso;
              (queuedItem as any).hourlySource = hourlySrc;
              try {
                const hourlyFile = path.resolve('state/autoapply/portal-review/hourly-discoveries.jsonl');
                fs.mkdirSync(path.dirname(hourlyFile), { recursive: true });
                fs.appendFileSync(hourlyFile, JSON.stringify({
                  id: queuedItem.id,
                  title: lead.roleTitle,
                  company: lead.company,
                  jobUrl: directAtsUrl,
                  location: lead.location,
                  status: 'queued',
                  postedAt: '',
                  isHourlyFresh: false,
                  discoveredAt: nowIso,
                  hourlySource: hourlySrc,
                }) + '\n', 'utf8');
              } catch {}
              freshDiscoveredCount++;
            } catch {}
          }
        }

        if (linkedInJobs.status === 'fulfilled') {
          for (const rawJob of linkedInJobs.value) {
            if (EXCLUDED_DISCOVERY.test(rawJob.company)) continue;
            const matched = matchLinkedInJobToCompany(rawJob.company);
            if (matched) {
              const directAtsUrl = getCompanyAtsUrl(matched);
              if (directAtsUrl && URL.canParse(directAtsUrl) && !EXCLUDED_DISCOVERY.test(directAtsUrl)) {
                try {
                  const job = await enrichLinkedInGuestJobDetail(rawJob).catch(() => rawJob);
                  const nowIso = new Date().toISOString();
                  const queuedItem = queue.enqueue({
                    externalJobId: `li_${job.jobId}`,
                    title: job.title,
                    company: job.company,
                    jobUrl: directAtsUrl,
                    location: job.location,
                    postedAt: '',
                  });
                  (queuedItem as any).isHourlyFresh = false;
                  (queuedItem as any).discoveredAt = nowIso;
                  (queuedItem as any).hourlySource = 'linkedin_1h';
                  try {
                    const hourlyFile = path.resolve('state/autoapply/portal-review/hourly-discoveries.jsonl');
                    fs.mkdirSync(path.dirname(hourlyFile), { recursive: true });
                    fs.appendFileSync(hourlyFile, JSON.stringify({
                      id: queuedItem.id,
                      title: job.title,
                      company: job.company,
                      jobUrl: directAtsUrl,
                      location: job.location,
                      status: 'queued',
                      postedAt: '',
                      sourceListedAt: job.listedAt,
                      isHourlyFresh: false,
                      discoveredAt: nowIso,
                      hourlySource: 'linkedin_1h',
                    }) + '\n', 'utf8');
                  } catch {}
                  freshDiscoveredCount++;

                  if (job.recruiterName || job.recruiterProfileUrl) {
                    const domain = await resolveEmployerDomain(job.company, directAtsUrl);
                    findFreeCompanyLeads({
                      company: job.company,
                      domain,
                      personName: job.recruiterName,
                      personTitle: job.recruiterTitle,
                      linkedinUrl: job.recruiterProfileUrl,
                    }).then(lead => {
                      const draft = generateColdOutreachDraft(job.company, job.title, lead, profile);
                      recordOutreachLead(draft);
                    }).catch(() => {});
                  }
                } catch {}
              }
            }
          }
        }
        ingestedCount += freshDiscoveredCount;
        console.log(`[DRAIN] YC/HN/LinkedIn Discovery Ingestion: processed ${freshDiscoveredCount} postings.`);
      } catch (err: any) {
        console.warn(`[DRAIN] Discovery ingestion warning: ${err?.message || err}`);
      }

      // GEN-55: Sync all 7 GitHub Actions workflows safely from origin/main
      try {
        const pillarSync = await Promise.race([
          syncGitHubActionsPillars(dbPath),
          new Promise<{ fetched: boolean; officesSynced: boolean; companiesSynced: boolean; newJobsIngested: number }>(resolve =>
            setTimeout(() => resolve({ fetched: false, officesSynced: false, companiesSynced: false, newJobsIngested: 0 }), 10000)
          )
        ]);
        if (pillarSync.fetched) {
          console.log(`[DRAIN] GitHub Actions sync: offices=${pillarSync.officesSynced}, companies=${pillarSync.companiesSynced}, newJobs=${pillarSync.newJobsIngested}`);
        }
      } catch {}

      try {
        fs.writeFileSync(
          discoveryCachePath,
          JSON.stringify({ lastSyncAt: new Date().toISOString(), ingestedCount }, null, 2),
          'utf8'
        );
      } catch (err: any) {
        console.warn(`[DRAIN] Failed to write discovery cache: ${err?.message || err}`);
      }
    }

    };

    // Phase B: Continuous Autonomous Drain Loop (Step 421 / GEN-421)
    // Ticket GEN-506 & GEN-526: Continuous runner runs indefinitely unless STOP_AUTOAPPLY.flag is present
    const isContinuousSubmit = shouldSubmit;
    let batchNumber = 0;
    let pendingDiscovery: Promise<void> | null = null;
    let lastPillarSyncAt = 0;
    // Per-cycle counters, reset at the top of every cycle.
    let processedCount = 0;
    let startedJobs = 0;
    let appliedCount = 0;
    const loggedDeferredHosts = new Set<string>();

    while (!stopping() && batchNumber < maxCycles) {
      if (batchNumber > 0) {
        const changed = hotReload.hasBuildChangedOnDisk();
        if (changed.changed) {
          const pending = [backgroundHarvestPromise, pendingDiscovery].filter((promise): promise is Promise<void> => !!promise);
          await Promise.race([
            Promise.allSettled(pending),
            new Promise<void>(resolve => setTimeout(resolve, 5000))
          ]);
          const checkpointDb = new DatabaseSync(dbPath);
          try {
            checkpointDb.exec('PRAGMA busy_timeout = 5000');
            const checkpoint = checkpointDb.prepare('PRAGMA wal_checkpoint(FULL)').get() as { busy: number; log: number; checkpointed: number } | undefined;
            if (!checkpoint || checkpoint.busy !== 0 || (checkpoint.log >= 0 && checkpoint.log !== checkpoint.checkpointed)) {
              console.warn('[DRAIN] Build changed; WAL checkpoint is incomplete. Retrying before starting more jobs.');
              await waitForDaemonWake(stateDir, 5000, stopping);
              continue;
            }
          } finally { checkpointDb.close(); }
          console.log(`[DRAIN] Build changed (${changed.changedFile}); exiting at batch boundary for supervisor restart.`);
          break;
        }
      }
      batchNumber++;
      let cycleEligibleCount = 0;
      const cycleStartMs = Date.now();
      const cycleBudgetMs = Math.min(timeBudgetMinutes * 60 * 1000, 25 * 60 * 1000);
      const cycleDeadline = cycleStartMs + cycleBudgetMs;
      const targetChunkSize = Math.min(maxJobs, 20);
      const idleWaitMs = maxCycles < Infinity ? 200 : 30_000;
      let getCycleSleepMs = (fallbackMs = idleWaitMs) => (isOvernight ? 1_500 : fallbackMs);

      console.log(`\n================================================================`);
      console.log(`[INFINITE-DAEMON] 🚀 STARTING CYCLE #${batchNumber} at ${new Date(cycleStartMs).toISOString()}`);
      console.log(`================================================================`);

      try {
        const stopFlag = stopFlagPath(stateDir);
        if (stopping()) {
          console.log(`[DRAIN] STOP_AUTOAPPLY.flag detected at ${stopFlag}. Explicit operator stop requested. Exiting loop.`);
          break;
        }
        const diskCheck = assertSufficientDiskSpace();
        if (diskCheck.prunedPaths.length > 0) {
          console.log(`[DRAIN] [DISK GUARD] Pruned ${diskCheck.prunedPaths.length} stale temp/failure artifact(s) (>48h).`);
        }

        // Replenishment must never hold ready browser lanes behind discovery.
        const fastAtsQueuedCount = countFastAtsQueued();
        console.log(`[DRAIN] Eligible fast-ATS employer breadth: ${fastAtsQueuedCount}. Starting available lanes without waiting for discovery.`);
        if (fastAtsQueuedCount < 30 && !skipSync) {
          void requestFastAtsReplenishment(dbPath, ramWatchdog.getSnapshot().healthStatus === 'CRITICAL_RAM_RECOVERY');
          if (!pendingDiscovery && (forceSync || ramWatchdog.getSnapshot().healthStatus !== 'CRITICAL_RAM_RECOVERY')) {
            const discovery = syncDiscovery()
              .catch((err: any) => console.warn(`[DRAIN] Background discovery warning: ${err?.message || err}`))
              .finally(() => { if (pendingDiscovery === discovery) pendingDiscovery = null; });
            pendingDiscovery = discovery;
          }
        }
        if (!skipSync && Date.now() - lastPillarSyncAt >= 30 * 60_000) {
          lastPillarSyncAt = Date.now();
          syncGitHubActionsPillars(dbPath).then(ps => {
            console.log(`[BG-PILLAR-SYNC] fetched=${ps.fetched}, inserted=${ps.newJobsIngested} hunt.yml jobs`);
          }).catch(() => {});
        }
        if (stopping()) break;

        try {
          const docReport = check30MinZeroFillDroughtAndAutoHeal({ stateDir });
          if (docReport.healed) {
            console.log(`[DRAIN] Doctor self-healing applied: actions=[${docReport.actionsTaken.join(', ')}]`);
          }
        } catch {}

        if (!skipSync) {
          try {
            syncInboxLifecycleEvents(25).catch(() => {});
          } catch {}
        }

        const selectionStartedAt = Date.now();
        console.log('[DRAIN] Loading queue for candidate selection...');
        const allJobs = queue.list('queued');
        console.log(`[DRAIN] Loaded ${allJobs.length} queue rows in ${Date.now() - selectionStartedAt}ms; checking eligibility...`);
        const eligible: AutoaplyJobItem[] = [];
        let scannedJobs = 0;
        for (const job of allJobs) {
          if (++scannedJobs % 100 === 0) await new Promise<void>(resolve => setImmediate(resolve));
          if (stopping()) break;
          if (job.status !== 'queued') continue;
          // SmartRecruiters needs no account: its oneclick-ui is behind DataDome,
          // which the runner clears with a headful window for that host only.
          // Rows are picked normally again.
          // Ticket GEN-91: Fast-fail non-direct ATS jobs (filter in-memory without blocking disk writes)
          if (!isSupportedDirectAtsJobUrl(job.jobUrl)) { try { drainSelectionAccounting('unsupported_non_direct_ats_url', job.id); queue.skip(job.id, 'unsupported_non_direct_ats_url'); } catch {} continue; }
          if (isAtsRootUrl(job.jobUrl)) { try { drainSelectionAccounting('board_root_not_requisition', job.id); queue.skip(job.id, 'board_root_not_requisition'); } catch {} continue; }
          if (isStrictlyIsolatedTenant(job.company, job.jobUrl)) { try { drainSelectionAccounting('isolated_tenant', job.id); queue.skip(job.id, 'isolated_tenant'); } catch {} continue; }
          if (job.company && isServiceCompany(job.company)) { try { drainSelectionAccounting('ineligible_service_company', job.id); queue.skip(job.id, 'ineligible_service_company'); } catch {} continue; }
          const titleCheck = isEligibleEngineeringRoleTitle(job.title);
          if (!titleCheck.eligible) { try { drainSelectionAccounting(titleCheck.reason || 'ineligible_title', job.id); queue.skip(job.id, titleCheck.reason || 'ineligible_title'); } catch {} continue; }
          if (job.location) {
            if (!locationMatches(job.location)) { try { drainSelectionAccounting('ineligible_jd_location', job.id); queue.skip(job.id, 'ineligible_jd_location'); } catch {} continue; }
            if (!INDIA.test(job.location) && !/\b(?:worldwide|global|anywhere)\b/i.test(job.location)) {
              try { drainSelectionAccounting('unconfirmed_india_remote', job.id); queue.skip(job.id, 'unconfirmed_india_remote'); } catch {}
              continue;
            }
          }
          eligible.push(job);
        }

        cycleEligibleCount = eligible.length;
        console.log(`[DRAIN] Candidate selection: ${eligible.length} eligible in ${Date.now() - selectionStartedAt}ms`);
        if (stopping()) break;
        if (eligible.length === 0) {
          if ((!isContinuousSubmit && maxCycles === Infinity) || batchNumber >= maxCycles) break;
          console.log('[DRAIN] Queue idle; waiting for new work.');
          await waitForDaemonWake(stateDir, idleWaitMs, stopping);
          continue;
        }

        const queuedFastAtsCount = countFastAtsEmployerBreadth(eligible);
        if (queuedFastAtsCount < 30 && !skipSync) {
          void requestFastAtsReplenishment(dbPath, ramWatchdog.getSnapshot().healthStatus === 'CRITICAL_RAM_RECOVERY');
        }

        // Ticket GEN-474: Filter out previously attempted jobs while treating SQLite status = 'queued' as authoritative
        const freshQueued = filterUnattemptedJobs(eligible);
        if (freshQueued.length === 0) {
          if ((!isContinuousSubmit && maxCycles === Infinity) || batchNumber >= maxCycles) break;
          await waitForDaemonWake(stateDir, idleWaitMs, stopping);
          continue;
        }

      // Schwartzian transform: compute priority scores once in O(N) rather than O(N log N) inside .sort()
      const now = Date.now();
      const scoredCandidates = freshQueued.map((job) => {
        const aDateStr = (job as any).createdAt || job.postedAt;
        const aTime = Date.parse(aDateStr || '0') || 0;
        const score = computeJobPriorityScore({
          id: job.id,
          company: job.company,
          title: job.title,
          url: job.jobUrl || (job as any).url,
          createdAtMs: aTime,
          rowId: (job as any).rowId || 0,
          isHourlyFresh: Boolean((job as any).isHourlyFresh || (job as any).payload?.isHourlyFresh || (job as any).hourlySource),
          discoveredAt: (job as any).discoveredAt || (job as any).payload?.discoveredAt,
          payload: { ...(job as any).payload, postedAt: (job as any).payload?.postedAt ?? job.postedAt },
        }, now);
        return { job, score };
      });
      scoredCandidates.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return (Number((b.job as any).rowId) || 0) - (Number((a.job as any).rowId) || 0);
      });
      const sortedEligible = scoredCandidates.map((s) => s.job);

      const hostHealthPath = path.join(stateDir, 'host-health.json');

      // Ticket GEN-532: Asynchronous background harvest only when fast-ATS employer breadth is genuinely low (< 20)
      const currentFastAtsPool = countFastAtsEmployerBreadth(freshQueued);
      if (currentFastAtsPool < 20 && !skipSync) {
        void requestFastAtsReplenishment(dbPath, ramWatchdog.getSnapshot().healthStatus === 'CRITICAL_RAM_RECOVERY');
      }

      const workdayMaxRuns = Number(process.env.WORKDAY_MAX_RUNS_PER_HOUR || 0);
      const atsEgressGates: Record<string, AtsEgressGate> = {
        workday: new AtsEgressGate('workday', undefined, workdayMaxRuns > 0 ? { maxRunsPerHour: workdayMaxRuns } : {}),
        smartrecruiters: new AtsEgressGate('smartrecruiters'),
        greenhouse: new AtsEgressGate('greenhouse'),
      };

      // Ticket GEN-513, GEN-520, GEN-524 & GEN-532: Multi-lane DRR chunk selection excluding cooled-down ATS providers
      const _origHostReadyFn: (url: string) => boolean = (url) => isHostReadyForRequest(url, 45000, hostHealthPath);
      const hostReadyMemo = new Map<string, boolean>();
      const atsReadyMemo = new Map<string, boolean>();
      const isHostReadyMemoized = (url: string): boolean => {
        const urlAts = detectAtsForUrl(url);
        if (allowedOvernightAts && !allowedOvernightAts.has(urlAts)) {
          return false;
        }
        if (isOvernight && overnightGuard.isAtsShedForShift(urlAts)) {
          return false;
        }
        if (disabledAts.has(urlAts) || (disabledAts.has('amazon') && /amazon\.jobs/i.test(url))) {
          return false;
        }
        let atsOk = atsReadyMemo.get(urlAts);
        if (atsOk === undefined) {
          const gate = atsEgressGates[urlAts];
          const res = gate ? gate.checkAllowed() : undefined;
          atsOk = !res || res.allowed || res.reason === 'min_interval_pacing';
          atsReadyMemo.set(urlAts, atsOk);
        }
        if (!atsOk) return false;
        let hostKey = url;
        try { hostKey = new URL(url).hostname.toLowerCase(); } catch {}
        const cached = hostReadyMemo.get(hostKey);
        if (cached !== undefined) return cached;
        const ready = Boolean(_origHostReadyFn(url));
        hostReadyMemo.set(hostKey, ready);
        return ready;
      };
      getCycleSleepMs = (fallbackMs = idleWaitMs) => {
        if (!isOvernight) return fallbackMs;
        if (overnightHaltedReason) return 0;
        const candidateAts = [...(allowedOvernightAts ?? [])].filter((a) => !overnightGuard.isAtsShedForShift(a) && !disabledAts.has(a));
        if (candidateAts.length === 0) return 1_500;
        let shortestWaitMs = Infinity;
        for (const ats of candidateAts) {
          const gate = atsEgressGates[ats];
          if (!gate) return 1_500;
          const status = gate.checkAllowed();
          if (status.allowed) return 1_500;
          if (status.waitMs > 0 && status.waitMs < shortestWaitMs) {
            shortestWaitMs = status.waitMs;
          }
        }
        return Number.isFinite(shortestWaitMs) ? Math.min(60_000, Math.max(1_500, shortestWaitMs)) : 1_500;
      };
      const chunkCandidates = selectDiversifiedMultiLaneChunk(sortedEligible, Math.max(targetChunkSize * 6, 120), isHostReadyMemoized);
      const verifiedChunkJobs: AutoaplyJobItem[] = [];
      const preflightCacheById = new Map<string, PreflightResult>();
      let workdayInChunk = 0;
      let srInChunk = 0;

      if (chunkCandidates.length > 0) {
        const sweepLimit = Math.min(chunkCandidates.length, 120);
        const preSweepPool = chunkCandidates.slice(0, sweepLimit);
        let sweepCursor = 0;
        let preSkipped = 0;
        const sweepWorker = async (): Promise<void> => {
          while (sweepCursor < preSweepPool.length && verifiedChunkJobs.length < targetChunkSize && !stopping()) {
            const cand = preSweepPool[sweepCursor++];
            if (!cand) break;
            const ats = detectAtsForUrl(cand.jobUrl);
            try {
              const liveRes = await checkJobUrlLiveness(ats, cand.jobUrl, { timeoutMs: 5_000 });
              if (!liveRes.live) {
                try { drainSelectionAccounting('liveness_closed:' + (liveRes.reason || 'job_closed'), cand.id); queue.skip(cand.id, liveRes.reason || 'job_closed'); } catch {}
                if (/job_closed|http_404|http_410|closed_posting_marker|closed/i.test(liveRes.reason || '')) {
                  overnightTracker.preFlightClosedPruned++;
                }
                preSkipped++;
                continue;
              }
              const pfTimeout = /myworkdayjobs\.com|myworkdaysite\.com/i.test(cand.jobUrl) ? 4_000 : 8_000;
              const pf = await preflightJob(
                {
                  externalJobId: cand.externalJobId,
                  title: cand.title,
                  company: cand.company,
                  jobUrl: cand.jobUrl,
                  location: cand.location,
                },
                profile,
                { signal: AbortSignal.timeout(pfTimeout) }
              );
              if (pf.status === 'skipped') {
                try { drainSelectionAccounting('preflight_skipped:' + (pf.reason || 'unknown'), cand.id); queue.skip(cand.id, pf.reason || 'preflight_skipped'); } catch {}
                preSkipped++;
                continue;
              }
              if (verifiedChunkJobs.length >= targetChunkSize) break;
              const isWd = /myworkdayjobs\.com|myworkdaysite\.com/i.test(cand.jobUrl);
              const isSr = /smartrecruiters\.com|smartr\.me/i.test(cand.jobUrl);
              if (isWd && workdayInChunk >= Math.max(12, Math.floor(targetChunkSize * 0.6))) continue;
              if (isSr && srInChunk >= Math.max(10, Math.floor(targetChunkSize * 0.5))) continue;
              if (isWd) workdayInChunk++;
              if (isSr) srInChunk++;
              preflightCacheById.set(cand.id, pf);
              verifiedChunkJobs.push(cand);
            } catch {
              // Fall back to processSingleJob preflight on transient probe error
              if (verifiedChunkJobs.length < targetChunkSize) {
                verifiedChunkJobs.push(cand);
              }
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(8, preSweepPool.length) }, () => sweepWorker()));
        if (preSkipped > 0 || verifiedChunkJobs.length > 0) {
          console.log(`[DRAIN] Concurrent pre-flight swept ${sweepCursor} queued URL(s): ${verifiedChunkJobs.length} live & eligible, ${preSkipped} skipped (0 browser RAM).`);
        }
      }

      if (verifiedChunkJobs.length === 0) {
        if ((!isContinuousSubmit && maxCycles === Infinity) || batchNumber >= maxCycles || stopping()) break;
        await waitForDaemonWake(stateDir, getCycleSleepMs(idleWaitMs), stopping);
        continue;
      }
      const candidatePool = verifiedChunkJobs;
      const targetLanes = ramWatchdog.beginChunkReservation(configuredLanes || 3);
      if (targetLanes === 0) {
        console.log('[DRAIN] No shared RAM slots; deferring without claiming jobs');
        if (batchNumber >= maxCycles || stopping()) break;
        await waitForDaemonWake(stateDir, getCycleSleepMs(idleWaitMs), stopping);
        continue;
      }
      const lanes = createExecutionLanes(candidatePool, targetLanes);
      const activeLanes = (Object.keys(lanes) as Array<keyof typeof lanes>).filter(k => (lanes[k]?.length ?? 0) > 0);
      console.log(
        `[DRAIN] Selected ${candidatePool.length} diversified multi-lane chunk jobs (out of ${eligible.length} queued) partitioned into: ${activeLanes.map(k => `${k}(${lanes[k]?.length ?? 0})`).join(', ')}. Running drain (lanes: ${targetLanes}, budget: ${(cycleBudgetMs / 60000).toFixed(0)}m, max: ${targetChunkSize})...`
      );

    const startTime = Date.now();
    const maxDurationMs = timeBudgetMinutes * 60 * 1000;
    // Reset per-cycle counters (declared at cycle scope above)
    processedCount = 0; startedJobs = 0; appliedCount = 0;
    const laneSlots = new FairLaneSlots(() => Math.min(targetLanes, ramWatchdog.getRecommendedLanes()));
    loggedDeferredHosts.clear();
    // Hoist applied-list snapshot once per cycle (not per job) — O(N) SQLite scan amortized
    const cycleAppliedList = queue.list('applied');

    const processSingleJob = async (
      job: AutoaplyJobItem,
      laneRunner: AutoApplyRunner,
      laneProfileDir: string,
      laneKey = 'default'
    ): Promise<void> => {
      if (stopping() || isFatalRecovering || pendingBrowserSetups.has(laneRunner) || startedJobs >= maxJobs || Date.now() - startTime >= maxDurationMs) return;
      const intakeStartMs = Date.now();
      const attemptTimestamp = intakeStartMs;
      const attemptId = `${job.id}:${attemptTimestamp}`;
      const timeoutConfig = getProviderTimeoutConfig(job.jobUrl);
      const totalBudgetMs = timeoutConfig.maxTotalMs;
      const deadline = new AttemptDeadline(totalBudgetMs, intakeStartMs);

      const sessionDir = path.join(
        stateDir,
        'applications',
        createHash('sha256').update(job.canonicalKey || job.jobUrl).digest('hex').slice(0, 20)
      );

      const attemptCtx: ActiveJobContext = {
        id: job.id,
        attemptId,
        company: job.company,
        jobUrl: job.jobUrl,
        sessionDir,
        startedAt: intakeStartMs,
        status: 'starting',
      };
      activeAttempts.set(job.id, attemptCtx);

      // GEN-470: 30-Day Duplicate Role Dedup Guard (0ms check, using cycle-snapshot)
      if (isAlreadyAppliedSameCompanyRoleWithin30Days(job.company, job.title, cycleAppliedList)) {
        drainSelectionAccounting('already_applied_same_company_role_30d', job.id); queue.skip(job.id, 'already_applied_same_company_role_30d');
        console.log(`[DRAIN] Dedup guard 0ms skipped ${job.company} - ${job.title}: already applied in last 30 days.`);
        activeAttempts.delete(job.id);
        return;
      }

      const jobAts = detectAtsForUrl(job.jobUrl);
      const isWorkdayJob = jobAts === 'workday';
      const activeAtsGate = atsEgressGates[jobAts];
      let heldWorkdayEgressLock = false;
      if (activeAtsGate) {
        let egressCheck = activeAtsGate.checkAllowed();
        if (!egressCheck.allowed && egressCheck.reason === 'min_interval_pacing' && egressCheck.waitMs <= 15_000) {
          const paceWaitMs = Math.min(18_000, activeAtsGate.computeJitteredWaitMs(egressCheck.waitMs));
          await waitForDaemonWake(stateDir, paceWaitMs, stopping);
          if (stopping() || isFatalRecovering || Date.now() >= cycleDeadline) {
            activeAttempts.delete(job.id);
            return;
          }
          egressCheck = activeAtsGate.checkAllowed();
        }
        if (!egressCheck.allowed) {
          const deferKey = `${jobAts}-egress:${egressCheck.reason}`;
          if (!loggedDeferredHosts.has(deferKey)) {
            loggedDeferredHosts.add(deferKey);
            const wakeAt = new Date(Date.now() + egressCheck.waitMs).toISOString();
            console.warn(`[DRAIN] ${jobAts} egress gated (${egressCheck.reason}); deferring ${jobAts} jobs until ${wakeAt}`);
          }
          activeAttempts.delete(job.id);
          return;
        }
        if (isWorkdayJob) {
          const egressLock = activeAtsGate.acquireExclusiveLock('submission-daemon');
          if (!egressLock.acquired) {
            console.warn(`[DRAIN] Workday egress lock held by ${egressLock.holder}; deferring Workday turn.`);
            activeAttempts.delete(job.id);
            return;
          }
          heldWorkdayEgressLock = true;
        }
      }

      try {
      // Reserve before asynchronous preflight so sibling lanes cannot race.
      if (!isHostReadyForRequest(job.jobUrl, 45000, hostHealthPath)) {
        const hostKey = getRateLimitKey(job.jobUrl);
        if (!loggedDeferredHosts.has(hostKey)) {
          loggedDeferredHosts.add(hostKey);
          console.log(`[DRAIN] Host cooldown/backoff active for ${hostKey}, deferring job.`);
        }
        activeAttempts.delete(job.id);
        return;
      }
      const rateLimitKey = getRateLimitKey(job.jobUrl);
      try {
        if (rateLimitKey === 'unknown' || !reserveTenantRequest(rateLimitKey)) {
          activeAttempts.delete(job.id);
          return;
        }
      } catch {
        console.warn('[DRAIN] Tenant rate-limit state unavailable; deferring job.');
        activeAttempts.delete(job.id);
        return;
      }
      markHostOutcome(job.jobUrl, 'request', hostHealthPath);

      // Zero-browser HTTP Liveness & Fast JSON API Preflight Check
      const liveness = await runStepWithDeadline(deadline, 'API Preflight', () => checkJobUrlLiveness(jobAts, job.jobUrl)).catch(error => {
        if (error instanceof AttemptTimeoutError) throw error;
        return { live: true as const, retry: false, reason: undefined };
      });
      if (liveness.retry && liveness.reason === 'service_temporarily_unavailable') {
        recordClusterOutcome(job.jobUrl, '503', hostHealthPath);
        console.log(`[DRAIN] Fast API preflight deferred 503 maintenance on ${job.company}`);
        activeAttempts.delete(job.id);
        return;
      }
      if (!liveness.live) {
        if (/job_closed|http_404|http_410|closed_posting_marker/i.test(liveness.reason || '')) {
          overnightTracker.preFlightClosedPruned++;
        }
        drainSelectionAccounting('liveness_closed:' + (liveness.reason || 'job_closed'), job.id); queue.skip(job.id, liveness.reason || 'job_closed');
        console.log(`[DRAIN] Liveness preflight skipped ${job.company}: ${liveness.reason || 'job_closed'}`);
        activeAttempts.delete(job.id);
        return;
      }

      // Preflight validation with budget-aware deadline (reuse concurrent preflight cache when available)
      let preflight: PreflightResult = preflightCacheById.get(job.id) ?? { status: 'eligible', reason: '', checkedAt: new Date().toISOString() };
      if (!preflightCacheById.has(job.id)) {
      try {
        preflight = await runStepWithDeadline(
          deadline,
          'Preflight',
          async (signal) => {
            return preflightJob(
              {
                externalJobId: job.externalJobId,
                title: job.title,
                company: job.company,
                jobUrl: job.jobUrl,
                location: job.location,
              },
              profile,
              { signal }
            );
          },
          { clampMs: /myworkdayjobs\.com|myworkdaysite\.com/i.test(job.jobUrl) ? 4_000 : 12_000 } // WORKDAY_PREFLIGHT_4S_CLAMP_V2
        );
      } catch (err: any) {
        if (err instanceof AttemptTimeoutError || deadline.isExpired()) {
          queue.markFailed(job.id, `Setup timed out after ${deadline.elapsedMs()}ms during preflight; safe to retry`);
          activeAttempts.delete(job.id);
          return;
        }
        preflight = { status: 'eligible', reason: '', description: undefined, checkedAt: new Date().toISOString() };
      }
      }

      if (preflight.status === 'skipped') {
        drainSelectionAccounting('preflight_ineligible:' + (preflight.reason || 'unknown'), job.id); queue.skip(job.id, preflight.reason || 'preflight_ineligible');
        console.log(`[DRAIN] Preflight skipped ${job.company} (${jobAts}): ${preflight.reason || 'preflight_ineligible'}`);
        activeAttempts.delete(job.id);
        return;
      }

      if (activeAtsGate) {
        activeAtsGate.recordRunStart();
      }

      if (deadline.isExpired()) {
        queue.markFailed(job.id, `Setup timed out after ${deadline.elapsedMs()}ms before browser fork; safe to retry`);
        activeAttempts.delete(job.id);
        return;
      }

      let childRunner: AutoApplyRunner;
      try {
        childRunner = await runStepWithDeadline(
          deadline,
          'Browser Fork',
          async (signal) => {
            pendingBrowserSetups.add(laneRunner);
            try {
              if (!laneRunner.isConnected()) {
                await laneRunner.close().catch(() => {});
                signal.throwIfAborted();
                await laneRunner.initBrowser(headless, undefined, laneProfileDir);
                signal.throwIfAborted();
              }
              try {
                return await laneRunner.forkApplicationContext(path.join(sessionDir, 'storage-state.json'));
              } catch {
                signal.throwIfAborted();
                await laneRunner.close().catch(() => {});
                signal.throwIfAborted();
                await laneRunner.initBrowser(headless, undefined, laneProfileDir);
                signal.throwIfAborted();
                try {
                  return await laneRunner.forkApplicationContext(path.join(sessionDir, 'storage-state.json'));
                } catch {
                  signal.throwIfAborted();
                  return await laneRunner.forkApplication(laneProfileDir, headless);
                }
              }
            } finally {
              if (signal.aborted) await laneRunner.close().catch(() => {});
              pendingBrowserSetups.delete(laneRunner);
            }
          },
          {
            onLateResource: async (lateChild) => {
              console.warn(`[DRAIN] Disposing late forked browser context for ${job.company}`);
              try {
                await lateChild.close();
              } catch {}
            },
          }
        );
      } catch (err: any) {
        queue.markFailed(job.id, `Setup timed out after ${deadline.elapsedMs()}ms before browser fork; safe to retry`);
        activeAttempts.delete(job.id);
        return;
      }

      attemptCtx.runner = childRunner;
      attemptCtx.status = 'running';

      // Generate tailored resume for the job archetype (GEN-42) bounded by remaining budget
      let jobProfile = profile;
      if (!deadline.isExpired()) {
        try {
          const tailored = await runStepWithDeadline(
            deadline,
            'Resume Generation',
            async (signal) => {
              return buildTailoredResumePair(
                {
                  title: job.title,
                  description: preflight.description || (job as any).description || (job as any).payload?.jdText || job.title,
                  company: job.company,
                },
                profile,
                path.join(sessionDir, 'resume'),
                { signal, context: childRunner.getBrowserContext() ?? undefined }
              );
            }
          );
          if (tailored && tailored.pdfPath && fs.existsSync(tailored.pdfPath)) {
            jobProfile = {
              ...profile,
              documents: {
                ...profile.documents,
                resume: tailored.pdfPath,
              },
            };
          }
        } catch (err: any) {
          if (err instanceof AttemptTimeoutError || deadline.isExpired()) {
            await childRunner.close().catch(() => {});
            queue.markFailed(job.id, `Setup timed out after ${deadline.elapsedMs()}ms during resume generation; safe to retry`);
            activeAttempts.delete(job.id);
            return;
          }
          console.warn(`[DRAIN] Tailored resume generation failed for ${job.company}, using default profile: ${err?.message || err}`);
        }
      } else {
        await childRunner.close().catch(() => {});
        queue.markFailed(job.id, `Setup timed out after ${deadline.elapsedMs()}ms before resume generation; safe to retry`);
        activeAttempts.delete(job.id);
        return;
      }

      // Bounded network readiness check
      if (deadline.isExpired()) {
        await childRunner.close().catch(() => {});
        queue.markFailed(job.id, `Setup timed out after ${deadline.elapsedMs()}ms before network check; safe to retry`);
        activeAttempts.delete(job.id);
        return;
      }

      try {
        await runStepWithDeadline(
          deadline,
          'Network Check',
          async (_signal, budget) => {
            const netBudget = Math.min(45_000, budget);
            return waitUntilNetworkOnline(5000, netBudget);
          },
          { clampMs: 45_000 }
        );
      } catch (err: any) {
        if (err instanceof AttemptTimeoutError || deadline.isExpired()) {
          await childRunner.close().catch(() => {});
          queue.markFailed(job.id, `Setup timed out after ${deadline.elapsedMs()}ms before network check; safe to retry`);
          activeAttempts.delete(job.id);
          return;
        }
      }

      // Compute exact remaining wall-time budget covering all setup phases
      const remainingBudgetMs = deadline.remainingMs();
      if (remainingBudgetMs <= 0 || deadline.isExpired()) {
        await childRunner.close().catch(() => {});
        queue.markFailed(job.id, `Setup timed out after ${deadline.elapsedMs()}ms against ${totalBudgetMs}ms budget before runner start; safe to retry`);
        activeAttempts.delete(job.id);
        return;
      }

      // RUNNER-HANG-01: HARD outer per-job wall-clock kill — 120s for
      // greenhouse/lever/ashby/breezy, 180s for Workday. No setup phase can
      // spin 31 minutes waiting for a browser ever again.
      const perJobHardCapMs = isWorkdayJob ? 180_000 : 120_000;
      const baseAdaptiveCeilingMs = Math.min(
        Math.max(remainingBudgetMs, Math.max(12 * 60_000, MAX_ADAPTIVE_ATTEMPT_MS) - deadline.elapsedMs()),
        perJobHardCapMs
      );
      const adaptiveCeilingMs = Math.min(baseAdaptiveCeilingMs, perJobHardCapMs);
      const watchdogRunwayMs = Math.min(remainingBudgetMs, perJobHardCapMs);
      const activityWatchdog = new JobActivityWatchdog(watchdogRunwayMs, timeoutConfig.maxIdleMs, adaptiveCeilingMs);
      const options: AutoApplyOptions = {
        url: job.jobUrl,
        jobId: job.id,
        attemptId,
        lane: String(laneKey),
        profile: jobProfile,
        mode: 'stealth',
        headless,
        submit: shouldSubmit,
        resume: true,
        retryReviewed: false,
        preserveReviewedValues: false,
        safeCrashRecovery: true,
        onPhase: (phase, step) => queue.recordEvent(job.id, phase, step),
        keepOpen: false,
        sessionDir,
        browserProfileDir: laneProfileDir,
        company: job.company,
        applicationCountry: 'India',
        applicationLocation: job.location,
        applicationBrief: preflight.description ? { title: job.title, company: job.company, text: preflight.description } : undefined,
        model: sharedGroundedModel,
        mailbox,
        vault,
        requisition: canonicalRequisition(job.jobUrl, job.externalJobId),
        timeoutMs: adaptiveCeilingMs, // ADAPTIVE_RUNNER_TIMEOUT_V2
        activityWatchdog,
      };

      // Claim before opening the application; a failed claim must not navigate the employer site.
      if (!queue.markApplying(job.id, attemptId)) {
        await childRunner.close().catch(() => {});
        activeAttempts.delete(job.id);
        return;
      }
      startedJobs++;
      // RUNNER-HANG-01: pre-fork RAM gate. Measure Windows available RAM via
      // Win32_OperatingSystem (5s cache), reap orphans once, and if the host is
      // still below 550MB, exit this job as deferred_low_ram instead of
      // spinning for 31 minutes before the browser fork.
      const ramGate = await gatePreForkRam({ reapOrphans: () => Promise.resolve(reapOrphanedAutomationBrowsers()) });
      if (ramGate.status === 'deferred_low_ram') {
        console.warn(`[DRAIN] deferred_low_ram only ${ramGate.freeMb}MB free before browser fork for ${job.company}; moving to next job.`);
        await childRunner.close().catch(() => {});
        activeAttempts.delete(job.id);
        queue.markFailed(job.id, `deferred_low_ram: only ${ramGate.freeMb}MB available before browser fork; safe to retry`);
        startedJobs--;
        return;
      }
      const pooledBrowser = await getSharedPoolBrowser().catch(() => undefined);
      if (pooledBrowser) (options as any).browser = pooledBrowser;
      const jobStartedAt = new Date().toISOString();
      const jobStartMs = Date.now();
      let report: BotRunReport | undefined;

      // FIX 3: Pre-Browser Bootstrap Checkpoint to prevent false paused_for_review on early timeout
      const cpFile = path.join(sessionDir, 'checkpoint.json');
      let shouldWriteBootstrap = true;
      try {
        if (fs.existsSync(cpFile)) {
          const existing = JSON.parse(fs.readFileSync(cpFile, 'utf8'));
          if (
            existing?.submissionAttempted === true ||
            existing?.report?.submissionAttempted === true ||
            (existing?.report && hasObservedApplicationReceipt(existing.report))
          ) {
            shouldWriteBootstrap = false;
          }
        }
      } catch {
        shouldWriteBootstrap = true;
      }
      if (shouldWriteBootstrap) {
        fs.mkdirSync(sessionDir, { recursive: true });
        fs.writeFileSync(
          cpFile,
          JSON.stringify(
            {
              applicationUrl: job.jobUrl,
              jobId: job.id,
              phase: 'bootstrap',
              report: {
                url: job.jobUrl,
                status: 'applying',
                submissionAttempted: false,
                fieldsFound: 0,
                fieldsFilled: 0,
                startTime: jobStartedAt,
                logs: [],
              },
            },
            null,
            2
          ),
          'utf8'
        );
      }

      try {
        report = await runWithHardTimeout(
          childRunner.run(options),
          adaptiveCeilingMs, // ADAPTIVE_HARD_TIMEOUT_V2
          `Job ${job.company}`,
          () => {
            // Synchronously freeze runner on deadline expiration
            childRunner.abort();
            void childRunner.close().catch(() => {});
            if (isOvernight) {
              console.warn(`[OVERNIGHT] Hard timeout (${Math.round(adaptiveCeilingMs / 1000)}s) killed ${job.company} (${jobAts})`);
              reapOrphanedAutomationBrowsers();
            }
          },
          () => activityWatchdog.remainingMs(),
          () => (childRunner as any).getLastVerifiedProgress?.(),
        );
      } catch (err: any) {
        // Freeze synchronously FIRST before reading evidence!
        childRunner.abort();

        const isNetDrop = isOfflineDinoOrNetworkError(err?.message || '') ||
          /\b(Wi-Fi \/ DNS drop|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_NETWORK_CHANGED|ERR_CONNECTION_TIMED_OUT|network.*offline)\b/i.test(err?.message || '');

        // Read evidence safely while runner is frozen, BEFORE closing runner
        const partial = readPartialRunnerReport(sessionDir, { jobId: job.id, url: job.jobUrl, startedAt: jobStartMs });
        let checkpointReport: any = null;
        let isCheckpointReadable = false;
        let isCheckpointMissing = false;
        try {
          const cpFile = path.join(sessionDir, 'checkpoint.json');
          if (fs.existsSync(cpFile)) {
            const parsed = JSON.parse(fs.readFileSync(cpFile, 'utf8'));
            checkpointReport = parsed?.report;
            isCheckpointReadable = !!checkpointReport && typeof checkpointReport === 'object' && parsed.applicationUrl === job.jobUrl;
          } else {
            isCheckpointMissing = true;
          }
        } catch {
          isCheckpointReadable = false;
        }

        let hasPersistedSubmitEvents = false;
        try {
          hasPersistedSubmitEvents = !!queue.submissionClickAt(job.id);
        } catch {}

        const assessment = evaluateAttemptEvidence({
          checkpointReport,
          isCheckpointReadable,
          isCheckpointMissing,
          hasPersistedSubmitEvents,
          partialReport: partial,
          isNetworkDrop: isNetDrop,
        });

        report = {
          mode: 'stealth',
          url: job.jobUrl,
          ats: 'unknown',
          startTime: jobStartedAt,
          endTime: new Date().toISOString(),
          durationMs: Date.now() - jobStartMs,
          setupMs: partial?.setupMs ?? 0,
          navigationMs: partial?.navigationMs ?? 0,
          authMs: partial?.authMs ?? 0,
          formEntryMs: partial?.formEntryMs ?? 0,
          fillMs: partial?.fillMs ?? 0,
          validationMs: partial?.validationMs ?? 0,
          lastVerifiedProgress: partial?.lastVerifiedProgress || 'unknown',
          phaseOfFailure: partial?.phaseOfFailure || 'form_filling',
          fieldsFound: partial?.fieldsFound ?? 0,
          fieldsFilled: partial?.fieldsFilled ?? 0,
          unmappedFields: partial?.unmappedFields ?? 0,
          unmappedRequiredFields: partial?.unmappedRequiredFields ?? (partial?.unmappedFields ?? 1),
          validationErrors: partial?.validationErrors ?? 0,
          reachesReviewStep: false,
          isFullyCompleted: false,
          stepsTraversed: partial?.stepsTraversed ?? 0,
          status: assessment.status,
          reason: assessment.reason,
          reviewKind: assessment.reviewKind,
          humanInterventionRequired: assessment.isAmbiguous,
          submissionAttempted: assessment.submissionAttempted,
          receipt: assessment.receipt as any,
          actions: partial?.actions ?? [],
          logs: partial?.logs ?? [],
          attemptId,
        };

        if (partial) {
          report.logs = [...(partial.logs ?? []), `partial-report: ${partial.fieldsFilled ?? 0} field(s) filled before the hard timeout`];
          const trace = (partial.logs ?? []).slice(-4).map((line: string) => line.slice(0, 140));
          if (trace.length > 0) console.warn(`[DRAIN] Timeout trace for ${job.company}: ${trace.join(' | ')}`);
        }
        if (isNetDrop) console.log(`[DRAIN] Network failure during ${job.company}; marked for retry.`);
      } finally {
        await childRunner.close().catch(() => {});
        activeAttempts.delete(job.id);
        if (/timed out|runner closed|browser page closed/i.test(report?.reason || '')) {
          await laneRunner.close().catch(() => {});
          if (isOvernight) reapOrphanedAutomationBrowsers();
          for (const lockFile of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
            try { fs.unlinkSync(path.join(laneProfileDir, lockFile)); } catch {}
          }
        }
      }

      if (isFatalRecovering || (attemptCtx.status as string) === 'fatal_reviewed' || !report) {
        // Fatal handler already adjudicated this job. Drop normal continuation.
        return;
      }

      const jobFinishedAt = report.endTime || new Date().toISOString();
      const durationMs = report.durationMs || (Date.now() - jobStartMs);

      processedCount++;
      const isRateLimited = report.logs.some(l => /rate[- ]limit|\b(?:429|503)\b/i.test(l)) || /rate[- ]limit|too many requests|\b(?:429|503)\b/i.test(report.reason || '');
      const isChallenge = report.logs.some(l => /challenge|captcha|cloudflare/i.test(l)) || /challenge|captcha/i.test(report.reason || '') || report.reason === 'captcha_deferred';
      // Status routing compares against the full string: the 'queued' normalization
      // above narrows the union, which made the later retry branch look unreachable.
      const statusForRouting: string = report.status;

      try {
        if (isRateLimited) recordTenantHttpOutcome(rateLimitKey, /\b503\b/.test(`${report.reason || ''} ${report.logs.join(' ')}`) ? 503 : 429);
        else if (report.status === 'submitted') recordTenantHttpOutcome(rateLimitKey, 200);
      } catch {
        console.warn('[DRAIN] Could not persist tenant rate-limit outcome.');
      }

      if (isRateLimited) {
        markHostOutcome(job.jobUrl, 'rate_limited', hostHealthPath);
      } else if (isChallenge) {
        const isVisualCaptcha = /visual_grid|captcha_deferred/i.test(report.reason || '');
        markHostOutcome(job.jobUrl, isVisualCaptcha ? 'visual_captcha' : 'challenge', hostHealthPath);
        activeAtsGate?.recordCaptchaChallenge();
      } else if (report.status === 'submitted') {
        markHostOutcome(job.jobUrl, 'success', hostHealthPath);
        activeAtsGate?.recordCleanRun();
      } else if (report.status === 'failed') {
        markHostOutcome(job.jobUrl, 'error', hostHealthPath);
      }
      // A paused or skipped run says nothing about host health; recording
      // 'success' here made stuck hosts look healthy and hid the failures.

      if (report.reason === 'captcha_deferred' && lastCaptchaGap) {
        report.reason = `captcha_deferred:${lastCaptchaGap}`;
      }
      if (report.status === 'queued' && report.reason !== 'service_temporarily_unavailable' && report.reason !== 'wifi_drop_requeued') {
        report.status = 'paused_for_review';
        report.reason ||= 'Browser run interrupted; review before retrying';
      }
      const isConfirmedApplied = hasObservedApplicationReceipt(report);
      if ((report.status === 'submitted' || (report.status as string) === 'applied') && !isConfirmedApplied) {
        report.status = 'paused_for_review';
        report.reason = 'Submission lacks observed receipt; reconcile before retrying';
      }
      if (isConfirmedApplied) {
        recordClusterOutcome(job.jobUrl, 'success', hostHealthPath);
        report.status = 'submitted';
        appliedCount++;
        queue.markApplied(job.id, report.receipt!);
        try {
          const domain = await resolveEmployerDomain(job.company, job.jobUrl);
          const lead = await findFreeCompanyLeads({
            company: job.company,
            domain,
          });
          const draft = generateColdOutreachDraft(job.company, job.title, lead, profile);
          recordOutreachLead(draft);
        } catch {}
      } else if (report.status === 'paused_for_review') {
        queue.pauseForReview(job.id, report.reason);
      } else if (report.status === 'skipped') {
        queue.skip(job.id, report.reason);
      } else if (statusForRouting === 'queued' || report.reason === 'service_temporarily_unavailable' || report.reason === 'wifi_drop_requeued') {
        if (report.reason === 'service_temporarily_unavailable') {
          markHostOutcome(job.jobUrl, 'rate_limited', hostHealthPath);
          const clusterRes = recordClusterOutcome(job.jobUrl, 'service_temporarily_unavailable', hostHealthPath);
          if (clusterRes?.backoffUntil && clusterRes.backoffUntil > Date.now()) {
            console.warn(`[DRAIN] Cluster ${clusterRes.cluster} entered 15-minute cooldown (${clusterRes.consecutiveFailures} consecutive service_temporarily_unavailable). Rotating to healthy clusters.`);
          }
        }
        console.log(`[DRAIN] Maintenance/network retry on ${job.company}; kept queued with 0 attempt penalty.`);
      } else {
        queue.markFailed(job.id, report.reason || 'Unknown error');
      }

      const statusMap: Record<string, 'applied' | 'failed' | 'paused_for_review' | 'skipped' | 'queued'> = {
        submitted: 'applied',
        applied: 'applied',
        queued: 'queued',
        failed: 'failed',
        paused_for_review: 'paused_for_review',
        skipped: 'skipped',
      };
      const finalStatus = statusMap[report.status] || 'failed';
      const provider = (job as any).provider || canonicalRequisition(job.jobUrl, job.externalJobId)?.provider || report.ats || 'ats';

      overnightTracker.minAvailableRamMb = Math.min(overnightTracker.minAvailableRamMb, getAvailableRamMb());
      overnightTracker.llmCalls += report.llmCalls ?? 0;
      overnightTracker.llmCacheHits += report.llmCacheHits ?? 0;
      if (report.llmProvider) {
        overnightTracker.llmProvider = report.llmProvider;
      }
      if (finalStatus !== 'skipped' && finalStatus !== 'queued') {
        overnightTracker.attempted++;
      }
      if (finalStatus === 'applied') {
        overnightTracker.applied++;
        overnightTracker.appliedJobs.push({
          ats: provider,
          company: job.company,
          title: job.title,
          elapsedSec: Number((durationMs / 1000).toFixed(1)),
        });
      } else if (isChallenge) {
        overnightTracker.deferredCaptcha++;
      } else if (/validation|required|unmapped/i.test(report.reason || '')) {
        overnightTracker.failedValidation++;
      } else if (/timeout|timed out|step_timeout|wallclock/i.test(report.reason || '')) {
        overnightTracker.failedTimeout++;
      } else if (/needs_human_input/i.test(report.reason || '')) {
        overnightTracker.pausedHumanOnly++;
      }
      if (finalStatus !== 'applied' && finalStatus !== 'skipped' && finalStatus !== 'queued') {
        const errKey = (report.reason || finalStatus).slice(0, 120);
        overnightTracker.errorCounts.set(errKey, (overnightTracker.errorCounts.get(errKey) || 0) + 1);
      }
      for (const act of report.actions || []) {
        if (act.error === 'needs_human_input' && act.question) {
          overnightTracker.humanQuestions.set(act.question, (overnightTracker.humanQuestions.get(act.question) || 0) + 1);
        }
      }
      if (isOvernight) {
        const guardOutcome = overnightGuard.recordAttemptOutcome(provider, finalStatus, report.reason || finalStatus);
        if (guardOutcome.shedAts) {
          console.warn(`[OVERNIGHT] Shedding ${guardOutcome.shedAts} for remainder of shift after repeated zero-apply runs.`);
        }
        if (guardOutcome.haltShiftReason) {
          overnightHaltedReason = guardOutcome.haltShiftReason;
          console.error(`[OVERNIGHT] ${overnightHaltedReason}`);
        }
        overnightTracker.completedSinceFlush++;
        if (overnightTracker.completedSinceFlush >= overnightFlushEveryN || overnightHaltedReason) {
          overnightTracker.completedSinceFlush = 0;
          flushOvernightReport();
        }
      }

      // Always write run-history; deduplicated by canonical attemptId
      report.attemptId ||= attemptId;
      {
        appendJobRunHistory({
          attemptId,
          jobId: job.id,
          company: job.company,
          title: job.title,
          provider,
          lane: String(laneKey),
          url: job.jobUrl,
          status: finalStatus,
          reason: report.reason || finalStatus,
          fieldsFilled: report.fieldsFilled || 0,
          fieldsFound: report.fieldsFound,
          unmappedRequiredFields: report.unmappedRequiredFields,
          validationErrors: report.validationErrors,
          reachesReviewStep: report.reachesReviewStep,
          isFullyCompleted: report.isFullyCompleted,
          startedAt: jobStartedAt,
          finishedAt: jobFinishedAt,
          durationMs,
          receiptVerified: isConfirmedApplied,
          receiptSource: (report as { receiptSource?: 'network_post' | 'dom_confirmation' | 'url_redirect' | 'none' }).receiptSource,
          phaseOfFailure: report.phaseOfFailure,
          lastVerifiedProgress: report.lastVerifiedProgress,
          setupMs: report.setupMs,
          navigationMs: report.navigationMs,
          authMs: report.authMs,
          formEntryMs: report.formEntryMs,
          fillMs: report.fillMs,
          validationMs: report.validationMs,
        });
      }

      // AP-MEASURE-01: Terminal Outcome Deduplication in WAL SQLite
      try {
        queue.recordAttemptOutcome({
          attemptId,
          jobId: job.id,
          status: finalStatus,
          reason: report.reason || finalStatus,
          fieldsFilled: report.fieldsFilled || 0,
          unmappedRequiredFields: report.unmappedRequiredFields,
          validationErrors: report.validationErrors,
          reachesReviewStep: report.reachesReviewStep,
          isFullyCompleted: report.isFullyCompleted,
          receiptVerified: isConfirmedApplied,
          durationMs,
        });
      } catch {}

      // Ticket GEN-474: Record attempted job to persistent registry
      if (statusForRouting !== 'queued' && report.reason !== 'service_temporarily_unavailable' && report.reason !== 'wifi_drop_requeued') {
        recordAttemptedJob({
          jobId: job.id,
          url: job.jobUrl,
          company: job.company,
          status: finalStatus,
        });
      }

      const qItem = (queue as any).queue?.get(job.id);
      if (qItem) {
        qItem.lastRunStartedAt = jobStartedAt;
        qItem.lastRunFinishedAt = jobFinishedAt;
        qItem.durationMs = durationMs;
        qItem.fieldsFilled = report.fieldsFilled || 0;
        qItem.lane = String(laneKey);
        qItem.provider = provider;
        try { (queue as any).persist(qItem); } catch {}
      }

      try {
        (queue as any).store?.db?.prepare(`
          UPDATE applications
          SET payload = json_set(payload,
            '$.lastRunStartedAt', ?,
            '$.lastRunFinishedAt', ?,
            '$.durationMs', ?,
            '$.fieldsFilled', ?,
            '$.lane', ?,
            '$.provider', ?,
            '$.lastAttemptId', ?
          )
          WHERE id = ?
        `).run(jobStartedAt, jobFinishedAt, durationMs, report.fieldsFilled || 0, String(laneKey), provider, attemptId, job.id);
      } catch {}

      const remainingBackfill = queue.list('queued').length;
      console.log(
        `[DRAIN ${processedCount}/${maxJobs}] ${report.status === 'submitted' ? 'Applied' : 'Processed'}: ${job.company} (${report.status}${report.reason ? ': ' + report.reason : ''}) | Duration: ${(durationMs / 1000).toFixed(1)}s | Remaining Backfill: ${remainingBackfill}`
      );
      } finally {
        if (heldWorkdayEgressLock && activeAtsGate) {
          activeAtsGate.releaseExclusiveLock();
        }
      }
    };

    const runLane = async (laneKey: keyof typeof lanes): Promise<void> => {
      const jobs = lanes[laneKey] || [];
      if (jobs.length === 0) return;
      const laneProfileDir = path.resolve('state/autoapply', `browser-profile-lane-${laneKey}`);
      const laneRunner = new AutoApplyRunner();
      try {
        fs.mkdirSync(laneProfileDir, { recursive: true });
        let laneJobsProcessed = 0;
        for (const job of jobs) {
          if (stopping() || isFatalRecovering || startedJobs >= targetChunkSize || Date.now() >= cycleDeadline) break;
          // A rebuild should not wait for the whole cycle. Stop starting jobs as
          // soon as the artifacts change; the cycle boundary then exits cleanly
          // so the supervisor reloads the new code.
          if (hotReload.hasBuildChangedOnDisk().changed) {
            console.log(`[DRAIN] Build changed mid-cycle; no new jobs will start in this cycle.`);
            break;
          }
          let acquired = false;
          while (!acquired && !stopping() && !isFatalRecovering && Date.now() < cycleDeadline) {
            acquired = laneSlots.tryAcquire(String(laneKey));
            if (!acquired) await waitForDaemonWake(stateDir, 100, stopping);
          }
          if (!acquired || stopping() || isFatalRecovering || startedJobs >= targetChunkSize || Date.now() >= cycleDeadline) {
            laneSlots.release(String(laneKey));
            break;
          }
          ActiveJobRegistry.add(`drain-lane:${laneKey}`);
          try {
            await processSingleJob(job, laneRunner, laneProfileDir, String(laneKey));
          } catch (err: any) {
            console.error(`[DRAIN] Unhandled error processing job ${job.company} in lane ${laneKey}:`, err?.message || err);
            await laneRunner.close().catch(() => {});
          } finally {
            // Idle browser roots still consume RAM. Close before giving their
            // slot to a waiting provider, honoring a smaller RAM budget, or recycling every 8 jobs.
            laneJobsProcessed++;
            if (
              laneSlots.shouldCloseBeforeRelease(String(laneKey)) ||
              laneJobsProcessed % DEFAULT_OVERNIGHT_CONFIG.recycleBrowserEveryNJobs === 0
            ) {
              await laneRunner.close().catch(() => {});
            }
            laneSlots.release(String(laneKey));
            ActiveJobRegistry.delete(`drain-lane:${laneKey}`);
            if (isOvernight && !stopping() && detectAtsForUrl(job.jobUrl) !== 'workday') {
              await waitForDaemonWake(stateDir, 1_500, stopping);
            }
          }
        }
      } catch (err: any) {
        console.error(`[DRAIN] Lane ${laneKey} error:`, err?.message || err);
      } finally {
        await laneRunner.close().catch(() => {});
        laneSlots.release(String(laneKey));
        ActiveJobRegistry.delete(`drain-lane:${laneKey}`);
      }
    };

    let sharedPoolBrowser: any = null;
    let sharedPoolJobs = 0;
    let sharedPoolLaunchPromise: Promise<any> | null = null;
    async function getSharedPoolBrowser() {
      if (sharedPoolBrowser && sharedPoolBrowser.isConnected?.() && sharedPoolJobs < 30) {
        sharedPoolJobs++;
        return sharedPoolBrowser;
      }
      if (!sharedPoolLaunchPromise) {
        sharedPoolLaunchPromise = (async () => {
          try {
            if (sharedPoolBrowser && (sharedPoolJobs >= 30 || !sharedPoolBrowser.isConnected?.())) {
              await sharedPoolBrowser.close().catch(() => {});
              sharedPoolBrowser = null;
            }
            const { chromium } = await import('patchright');
            const show = process.env.DEBUG_SHOW_BROWSER === '1';
            sharedPoolBrowser = await chromium.launch({
              channel: 'chrome',
              headless: !show,
              args: [
                '--no-sandbox',
                '--window-size=1280,900',
                ...(show ? [] : ['--headless=new']),
                '--disable-blink-features=AutomationControlled',
                '--disable-dev-shm-usage',
                '--webrtc-ip-handling-policy=disable_non_proxied_udp',
                '--force-webrtc-ip-handling-policy',
              ],
            });
            sharedPoolJobs = 1;
            return sharedPoolBrowser;
          } finally {
            sharedPoolLaunchPromise = null;
          }
        })();
      }
      return sharedPoolLaunchPromise;
    }

    // Stagger lane launches by 2.5s to prevent concurrent context spikes
    const laneResults = await Promise.allSettled(
      activeLanes.map(async (k, idx) => {
        if (idx > 0) {
          await new Promise(r => setTimeout(r, idx * 3500));
        }
        return runLane(k);
      })
    );
    if (sharedPoolBrowser) { await sharedPoolBrowser.close().catch(() => {}); sharedPoolBrowser = null; }
    const failedLane = laneResults.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failedLane) throw failedLane.reason;

    console.log(`[DRAIN] [Batch #${batchNumber}] Completed batch execution (${processedCount} processed, ${appliedCount} applied).`);
      } catch (cycleErr: any) {
        console.error(`[INFINITE-DAEMON] ⚠️ Cycle #${batchNumber} error (recovering in 8s): ${cycleErr?.message || cycleErr}`);
        await new Promise(r => setTimeout(r, 8000)); // actual recovery pause promised in the log
      } finally {
        ramWatchdog.endChunkReservation();
      }

      if (stopping() || batchNumber >= maxCycles) {
        break;
      }

      // Preflight-skipped jobs never increment processedCount, so gate the idle
      // sleep on whether a browser actually launched.
      if (startedJobs === 0) await waitForDaemonWake(stateDir, getCycleSleepMs(idleWaitMs), stopping);
      if (stopping() || batchNumber >= maxCycles) break;

      // Step 421 (GEN-421): Inter-chunk cleanup between batches
      console.log(`[DRAIN] Performing inter-batch full cleanup and checking hot-respawn...`);
      ramWatchdog.performInterChunkFullCleanup();
      flushOvernightReport();
      const freed = scrubBrowserProfileCaches(stateDir);
      if (freed > 0) {
        console.log(`[DRAIN] [RAM DIET] Scrubbed ${freed} cache directories across browser profiles.`);
      }
      reapOrphanedAutomationBrowsers();
      const postBatchDisk = checkAndPruneDiskSpace();
      if (postBatchDisk.prunedPaths.length > 0) {
        console.log(`[DRAIN] [DISK GUARD] Post-batch pruned ${postBatchDisk.prunedPaths.length} stale temp/failure artifact(s).`);
      }
      // Refresh the park scoreboard every cycle; writing it only on exit left the
      // dashboard showing counts from the previous worker's shutdown.
      try {
        generateParkIssuesScoreboard(path.join(stateDir, 'queue.sqlite'));
      } catch (e) {
        console.warn('[DRAIN] Park scoreboard refresh failed:', e instanceof Error ? e.message : e);
      }

      // AUTONOMOUS_HOURLY_HUNT_SCHEDULER_V2: guaranteed local hourly Tier-0 + Hot-India hunt (isolated child frees RAM) + safe self-requeue
      if (!stopping() && !skipSync && ramWatchdog.getSnapshot().healthStatus !== 'CRITICAL_RAM_RECOVERY' && batchNumber < maxCycles && !hotReload.hasBuildChangedOnDisk().changed) {
        const hourlyStatePath = path.join(stateDir, 'hourly-hunt-state.json');
        let lastHourlyAt = 0;
        try {
          if (fs.existsSync(hourlyStatePath)) {
            const parsed = JSON.parse(fs.readFileSync(hourlyStatePath, 'utf8'));
            if (typeof parsed?.lastHourlyAt === 'number') lastHourlyAt = parsed.lastHourlyAt;
          }
        } catch {}
        if (Date.now() - lastHourlyAt >= 55 * 60 * 1000) {
          console.log('[HOURLY-HUNT] 60m timer due: launching non-blocking isolated Tier-0 hourly sweep (180s cap) + hot-India fast-ATS harvest + safe self-requeue...');
          try {
            fs.writeFileSync(hourlyStatePath, JSON.stringify({ lastHourlyAt: Date.now(), lastRunIso: new Date().toISOString() }, null, 2), 'utf8');
          } catch {}
          try {
            const recovered = resetEligiblePausedJobs(dbPath, 30);
            if (recovered > 0) console.log(`[HOURLY-HUNT] Safely auto-requeued ${recovered} transient pre-submit job(s).`);
          } catch {}
          try {
            const harvestScript = path.resolve('scripts/harvest-100-hourly-jobs.ts');
            if (fs.existsSync(harvestScript) && !(globalThis as any).__autoapplyHourlyHuntActive) {
              (globalThis as any).__autoapplyHourlyHuntActive = true;
              nodeChildProcess.execFile(
                process.execPath,
                ['--import', 'tsx', harvestScript],
                { timeout: 180_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
                (err, stdout) => {
                  (globalThis as any).__autoapplyHourlyHuntActive = false;
                  if (err) console.warn(`[HOURLY-HUNT] Tier-0 child warning: ${err.message}`);
                  else if (stdout) console.log(`[HOURLY-HUNT] ${stdout.trim().slice(-240)}`);
                }
              );
            }
          } catch (huntErr: any) {
            (globalThis as any).__autoapplyHourlyHuntActive = false;
            console.warn(`[HOURLY-HUNT] Tier-0 hourly sweep warning: ${huntErr?.message || huntErr}`);
          }
          if (!backgroundHarvestPromise) {
            const lowMem = ramWatchdog.getSnapshot().freeRamGb < 1.2;
            requestFastAtsReplenishment(dbPath, lowMem);
          }
        }
      }

      // Ticket GEN-528: Run inter-cycle discovery only when backlog is low (< 200 eligible) or explicitly forced
      if (!stopping() && !skipSync && !pendingDiscovery && (forceSync || (cycleEligibleCount < 200 && ramWatchdog.getSnapshot().healthStatus !== 'CRITICAL_RAM_RECOVERY')) && batchNumber < maxCycles && !hotReload.hasBuildChangedOnDisk().changed) {
        console.log(`[DRAIN] Running inter-cycle background discovery (45s hard cap)...`);
        try {
          const discovery = syncDiscovery().finally(() => { if (pendingDiscovery === discovery) pendingDiscovery = null; });
          pendingDiscovery = discovery;
          await Promise.race([
            discovery,
            new Promise<void>(resolve => setTimeout(resolve, 45_000))
          ]);
        } catch (discErr: any) {
          console.warn(`[DRAIN] Inter-cycle discovery warning: ${discErr?.message || discErr}`);
        }
      }

      // Breather between cycles to flush OS sockets and GC
      const breatherMs = maxCycles < Infinity ? 200 : getCycleSleepMs(8000);
      console.log(`[INFINITE-DAEMON] Breather ${breatherMs}ms before Cycle #${batchNumber + 1}...`);
      await new Promise(r => setTimeout(r, breatherMs));
    }
} finally {
    process.off('uncaughtException', onUncaughtException);
    process.off('unhandledRejection', onUnhandledRejection);
    ramWatchdog.stop();
    process.off('SIGINT', requestStop);
    process.off('SIGTERM', requestStop);
    process.off('SIGHUP', onHangup);
    dashboard.close();
    await mailbox?.close().catch(() => {});
    try {
      generateParkIssuesScoreboard(path.join(stateDir, 'queue.sqlite'));
    } catch (e) {
      console.error('[DRAIN] Failed to generate park scoreboard:', e);
    }
    queue.close();
    ramWatchdog.performInterChunkFullCleanup();
    flushOvernightReport();
    const freed = scrubBrowserProfileCaches(stateDir);
    if (freed > 0) {
      console.log(`[DRAIN] [RAM DIET] Scrubbed ${freed} cache directories across browser profiles.`);
    }
  }
}

export { main as runInfiniteDrainDaemon };

if (process.argv[1] && (process.argv[1].endsWith('drain-backfill-and-hourly.ts') || process.argv[1].endsWith('drain-backfill-and-hourly.js'))) {
  main()
    .then(() => process.exit(0))
    .catch(err => {
      console.error('[DRAIN] Fatal error:', err);
      process.exit(1);
    });
}
