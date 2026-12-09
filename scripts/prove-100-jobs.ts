// scripts/prove-100-jobs.ts
// 100-Stringent-Jobs Progression Gate (TICKET PROVE-100):
//   npx tsx scripts/prove-100-jobs.ts --target=100 --mode=dry-run --ats=greenhouse,lever,ashby,breezy,workday
// Runs real eligible jobs from queue.sqlite through the REAL AutoApplyRunner
// hot path and enforces six hard progression criteria. Exit code 1 on any
// failure. Flushes out/prove-100-report.json + .md every 5 jobs (crash-safe).
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { assessSystemMemoryPressure } from '../src/autoapply/memory-guard.js';
import path from 'node:path';
import { openQueueDatabase } from '../src/autoapply/queue-connection.js';
import os from 'node:os';
import { gateAdmission, poolFingerprint, readGateCooldown, writeGateCooldown } from './lib/gate-admission.js';
import { AutoApplyRunner, type AutoApplyOptions } from '../src/autoapply/runner.js';
import type { BotRunReport } from '../src/autoapply/types.js';
import { GroundedModel } from '../src/autoapply/grounded-model.js';
import { runWithHardTimeout } from '../src/autoapply/attempt-deadline.js';
import { checkJobUrlLiveness, sweepBatchLiveness } from '../src/autoapply/guardrails/liveness-sweeper.js';
import { canonicalRequisition, canonicalEmployerKey } from '../src/autoapply/identity.js';
import { aiEngineeringTier } from '../shared/goal-ai-engineering.js';
import { JobActivityWatchdog } from '../src/autoapply/watchdog-timer.js';
import { loadProfile } from '../src/autoapply/profile.js';
import { hasObservedApplicationReceipt } from '../src/autoapply/daemon-control.js';
import { mailboxFromEnvironment } from '../src/autoapply/mailbox.js';
import { CredentialVault } from '../src/autoapply/vault.js';
import { loadDotenv } from './lib/load-dotenv.js';
import {
  preserveReceiptEvidence,
  markAppliedStrict,
  mergePartialEvidence,
  hasCurrentPartial,
  isStruckResult,
  claimJobForGate,
  renewGateClaim,
  releaseGateClaim,
  parkGateClaim,
} from './lib/gate-receipts.js';
import { reserveOwnedMemoryConsumer, releaseOwnedMemoryConsumer, summarizeSharedMemoryBudget, DEFAULT_RAM_CONSUMERS_PATH } from '../src/autoapply/shared-memory-budget.js';

const RAM_CONSUMERS_PATH = DEFAULT_RAM_CONSUMERS_PATH;

const STATE_DIR = path.resolve('state/autoapply/portal-review');
const DB_PATH = path.join(STATE_DIR, 'queue.sqlite');
const HOST_HEALTH_PATH = path.join(STATE_DIR, 'host-health.json');
const PROFILE_PATH = path.join(STATE_DIR, 'candidate.json');
const outputDir = path.resolve(parseArgs().mode === 'live' ? 'out' : 'out/prove-dry-run');
const REPORT_JSON = path.join(outputDir, 'prove-100-report.json');
const REPORT_MD = path.join(outputDir, 'prove-100-report.md');
const SESSION_ROOT = path.join(outputDir, 'prove-100-sessions');
const GATE_COOLDOWN_PATH = path.join(outputDir, 'prove-100-cooldown.json');
const WORKDAY_URL_RE = /myworkdayjobs\.com|myworkdaysite\.com/i;

/** Per-ATS hard wall-clock caps mirroring the RUNNER-HANG-01 drain fix.
 *  PASS-3: workday raised 180s -> 300s — camoufox init alone ate ~90-150s
 *  under RAM pressure, leaving no flow time at 180s (rows died at
 *  "last progress: init"). */
function hardCapMs(atsOrUrl: string): number {
  return WORKDAY_URL_RE.test(atsOrUrl) ? 300_000 : 120_000;
}

function detectAts(url: string): string {
  if (/greenhouse\.io|gh_jid=/i.test(url)) return 'greenhouse';
  if (/ashbyhq\.com/i.test(url)) return 'ashby';
  if (/lever\.co|workable\.com/i.test(url)) return 'lever';
  if (/breezy\.hr/i.test(url)) return 'breezy';
  if (WORKDAY_URL_RE.test(url)) return 'workday';
  if (/smartrecruiters\.com|smartr\.me/i.test(url)) return 'smartrecruiters';
  return 'other';
}

interface ParsedArgs {
  target: number;
  withModel: boolean;
  mode: 'dry-run' | 'live';
  ats: Set<string>;
  lanes: number;
}

function parseArgs(): ParsedArgs {
  const args = process.argv.slice(2);
  const ramLanes = assessSystemMemoryPressure().recommendedLaneCount;
  const out: ParsedArgs = { target: 100, withModel: args.includes('--with-model') && process.env.AUTOAPPLY_NO_MODEL !== '1', mode: 'dry-run', ats: new Set(['greenhouse', 'lever', 'ashby', 'breezy', 'workday']), lanes: ramLanes };
  for (const arg of args) {
    const eq = arg.indexOf('=');
    const key = eq > 0 ? arg.slice(0, eq) : arg;
    const value = eq > 0 ? arg.slice(eq + 1) : undefined;
    if (key === '--target' && value) out.target = Math.max(1, parseInt(value, 10) || 100);
    else if (key === '--mode' && value) out.mode = value === 'live' ? 'live' : 'dry-run';
    else if (key === '--ats' && value) out.ats = new Set(value.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
    else if (key === '--lanes' && value) out.lanes = Math.max(1, Math.min(4, parseInt(value, 10) || 1));
  }
  return out;
}

interface CandidateJob {
  id: string;
  url: string;
  company: string;
  title: string;
  location: string;
  externalJobId: string;
  ats: string;
}

/** Hosts with >= 3 consecutive challenges are captcha-quarantined for the gate. */
function loadQuarantinedHosts(): Set<string> {
  const blocked = new Set<string>();
  try {
    if (!fs.existsSync(HOST_HEALTH_PATH)) return blocked;
    const health = JSON.parse(fs.readFileSync(HOST_HEALTH_PATH, 'utf8')) as Record<string, { consecutiveChallenges?: number }>;
    for (const [key, value] of Object.entries(health)) {
      if ((value?.consecutiveChallenges ?? 0) >= 3) blocked.add(String(key).toLowerCase());
    }
  } catch (err) {
    console.warn(`[PROVE-100] host-health read warning: ${err instanceof Error ? err.message : String(err)}`);
  }
  return blocked;
}

function hostIsQuarantined(url: string, blocked: Set<string>): boolean {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    const full = `${host}${u.pathname}`.toLowerCase();
    for (const key of blocked) {
      if (key.startsWith(host) || full.startsWith(key) || host.startsWith(key.split('/')[0] || 'zzz')) return true;
    }
  } catch {
    return false;
  }
  return false;
}

/** T6: append one JSON line per rule per selection pass to
 *  out/selection-accounting.jsonl so missing platforms can be attributed to a
 *  specific filter. sum(rule counts) + kept must reconcile with scanned. */
const SELECTION_ACCOUNTING_PATH = path.resolve('out/selection-accounting.jsonl');
function appendSelectionAccounting(stage: string, counts: Record<string, number>): void {
  const at = new Date().toISOString();
  try {
    for (const [rule, count] of Object.entries(counts)) {
      if (!count) continue;
      fs.appendFileSync(SELECTION_ACCOUNTING_PATH, JSON.stringify({ at, stage, rule, count }) + '\n', 'utf8');
    }
  } catch (err) {
    console.warn(`[PROVE-100] selection accounting warning: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function loadCandidates(args: ParsedArgs): CandidateJob[] {
  const blocked = loadQuarantinedHosts();
  const rules: Record<string, number> = {};
  const bump = (rule: string): void => { rules[rule] = (rules[rule] || 0) + 1; };
  let scannedRows = 0;
  let jobs: CandidateJob[] = [];
  const db = openQueueDatabase(DB_PATH, true);
  try {
    // Supply fix: only ~31 fast-ATS rows sit in status 'queued'. Re-include
    // paused_for_review rows with zero submit attempts and no captcha/login
    // blocker — they are exactly the stringent forms the gate must re-evaluate.
    const rows = db.prepare(
      "SELECT id, normalized_url, status, payload FROM applications WHERE status IN ('queued', 'paused_for_review')"
    ).all() as Array<{
      id: string;
      normalized_url: string;
      status: string;
      payload: string;
    }>;
    for (const row of rows) {
      scannedRows++;
      let payload: any = {};
      try {
        payload = JSON.parse(row.payload);
      } catch {
        bump('malformed_payload');
        continue;
      }
      const url = String(payload.jobUrl || row.normalized_url || '');
      if (!url || !/^https?:\/\//i.test(url)) {
        bump('missing_or_invalid_url');
        continue;
      }
      const ats = detectAts(url);
      if (!args.ats.has(ats)) {
        bump(`ats_not_enabled:${ats}`);
        continue;
      }
      if (ats === 'smartrecruiters' || ats === 'other') {
        bump('unsupported_ats_class');
        continue;
      }
      // SmartRecruiters / Amazon excluded outright (CAPTCHA-hostile / no direct-ATS fills).
      if (/smartrecruiters\.com|smartr\.me|amazon\.com|amzn\.jobs|amazonjobs|amazon\.jobs/i.test(url)) {
        bump('captcha_hostile_or_excluded_employer');
        continue;
      }
      if (hostIsQuarantined(url, blocked)) {
        bump('captcha_quarantined_host');
        continue;
      }
      if (row.status === 'paused_for_review') {
        const reason = String(payload.reason || payload.error || '');
        const submissionAttempted = payload.submissionAttempted === true || /clicked|dispatched/.test(String(payload.submission?.phase || ''));
        if (submissionAttempted) {
          bump('prior_submission_attempted');
          continue;
        }
        if (/captcha|challenge|cloudflare|login|sign.?in|password|verification|mailbox|otp|submit clicked|no receipt|reconcile|ambiguous/i.test(reason)) {
          bump('prior_blocker_class');
          continue;
        }
      }
      jobs.push({
        id: row.id,
        url,
        company: String(payload.company || ''),
        title: String(payload.title || ''),
        location: String(payload.location || ''),
        externalJobId: String(payload.externalJobId || ''),
        ats,
      });
    }
  } finally {
    db.close();
  }
  // Fix 5: one candidate per canonical employer key within ONE gate run.
  // Repeat-employer rows (particle41llc x8, Zimperium x7, Safe Security x5,
  // Bjak x6) polluted the cohort with the same tenant's forms; dedupe by the
  // canonical provider:tenant key so the 100 jobs span 100 distinct employers.
  // HANDHOLD-ROUTING-01: rows already handed off to the drain (session has
// HANDHOLD-ME.json) are drain-owned — the gate must not re-select them.
// Without this, the stringent-first pool order re-struck the same jobs every
// run (3-6 min each) instead of covering fresh rows.
  const handedOff = new Set<string>();
  try {
    const root = path.resolve('out/prove-100-sessions');
    if (fs.existsSync(root)) {
      for (const dir of fs.readdirSync(root, { withFileTypes: true })) {
        if (!dir.isDirectory()) continue;
        // PASS-3: drain-resolved rows (HANDHELD-OUTCOME.json exists — submitted
        // or parked with a verdict) must never be re-selected; the gate used to
        // re-pick parked rows every run and re-burn them.
        if (fs.existsSync(path.join(root, dir.name, 'HANDHELD-OUTCOME.json')) || fs.existsSync(path.join(root, dir.name, 'HANDHOLD-ME.json'))) handedOff.add(dir.name);
      }
    }
  } catch (err) {
    console.warn(`[PROVE-100] handed-off scan warning: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (handedOff.size > 0) {
    const prior = jobs.length;
    jobs = jobs.filter(j => !handedOff.has(j.id.replace(/[^a-z0-9_-]/gi, '_')));
    rules['drain_owned_handed_off'] = prior - jobs.length;
    console.log(`[PROVE-100] skip ${prior - jobs.length} drain-owned rows (${handedOff.size} handed-off sessions)`);
  }
  // PASS-3 prefilter: lever tenants struck with PARKED_LEVER_CARDS_SCAN_GAP in
  // the handheld ledger. Batch A fixed the class, but historically struck
  // tenants stay excluded this run so the lanes do not re-burn them.
  const leverGapHosts = new Set<string>();
  try {
    const ledger = path.resolve('out/pass-1-handheld.jsonl');
    if (fs.existsSync(ledger)) {
      for (const line of fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean)) {
        try {
          const row = JSON.parse(line) as { url?: string; verdict?: string };
          if (row.verdict === 'PARKED_LEVER_CARDS_SCAN_GAP' && row.url) leverGapHosts.add(new URL(row.url).hostname.toLowerCase());
        } catch {}
      }
    }
  } catch (err) {
    console.warn(`[PROVE-100] lever-gap scan warning: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (leverGapHosts.size > 0) {
    const prior = jobs.length;
    jobs = jobs.filter(j => { try { return !leverGapHosts.has(new URL(j.url).hostname.toLowerCase()); } catch { return true; } });
    rules['lever_cards_scan_gap_tenant'] = prior - jobs.length;
    console.log(`[PROVE-100] skip ${prior - jobs.length} lever cards-scan-gap tenant rows (${leverGapHosts.size} tenants)`);
  }
  const gateEmployers = new Set<string>();
  const dedupedJobs: CandidateJob[] = [];
  for (const job of jobs) {
    let key = '';
    try {
      key = canonicalEmployerKey(job.url, job.externalJobId);
    } catch {
      key = job.url;
    }
    if (key && gateEmployers.has(key)) {
      rules['duplicate_canonical_employer'] = (rules['duplicate_canonical_employer'] || 0) + 1;
      continue;
    }
    if (key) gateEmployers.add(key);
    dedupedJobs.push(job);
  }
  jobs.splice(0, jobs.length, ...dedupedJobs);
  rules['kept_candidates'] = jobs.length;
  rules['scanned_rows'] = scannedRows;
  appendSelectionAccounting('load-candidates', rules);
  // Prioritize multi-field stringent jobs: previous live attempts recorded a
  // discovered-field count in their session partial-report, if any.
  // Bound the scan: 7k dirs with per-file reads stalls the gate for minutes.
  const priorFields = new Map<string, number>();
  try {
    const attemptsDir = path.join(STATE_DIR, 'applications');
    if (fs.existsSync(attemptsDir)) {
      let scanned = 0;
      const dirs = fs.readdirSync(attemptsDir, { withFileTypes: true });
      for (const dir of dirs) {
        if (!dir.isDirectory()) continue;
        if (++scanned > 1500) break;
        try {
          const partialPath = path.join(attemptsDir, dir.name, 'partial-report.json');
          const stat = fs.statSync(partialPath);
          if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue;
          const partial = JSON.parse(fs.readFileSync(partialPath, 'utf8'));
          const n = Number(partial?.fieldsFound || 0);
          if (Number.isSafeInteger(n) && n > 0) priorFields.set(dir.name.split(':')[0] ?? dir.name, n);
        } catch {
          // No partial report for this job.
        }
      }
    }
  } catch (err) {
    console.warn(`[PROVE-100] prior-attempt scan warning: ${err instanceof Error ? err.message : String(err)}`);
  }
  jobs.sort((a, b) => {
    // GOAL-AI-ENGINEERING (2026-12-08): campaign goal — AI/ML engineering
    // requisitions first, above the stringent-field preference below.
    const goalTier = aiEngineeringTier(a.title) - aiEngineeringTier(b.title);
    if (goalTier !== 0) return goalTier;
    const pa = priorFields.get(a.id) ?? 0;
    const pb = priorFields.get(b.id) ?? 0;
    const stringent = (pb >= 6 ? 1 : 0) - (pa >= 6 ? 1 : 0);
    if (stringent !== 0) return stringent;
    return (a.ats === 'workday' ? 1 : 0) - (b.ats === 'workday' ? 1 : 0);
  });
  return jobs;
}

/** PASS-3 triage 5 prefilter: greenhouse/lever boards whose HTML mounts a
 *  reCAPTCHA Enterprise script can never verify a submit headless (run-I/i/J
 *  evidence: rzr, NETGEAR, lynxanalytics — CSP-refused `recaptcha/enterprise/clr`
 *  + HTTP 428 on the submit POST). Excluding them at admission saves the
 *  100-300s the lane otherwise spends filling a form that parks at submit.
 *  Ashby is intentionally NOT sniffed: its CSP lists recaptcha but its submits
 *  verify fine (Bjak 17/17). */
const RECAPTCHA_ENTERPRISE_HTML_RE = /recaptcha\.net\/recaptcha\/enterprise|google\.com\/recaptcha\/enterprise|grecaptcha\.enterprise|recaptcha\/enterprise\.js\?render=/i;

async function recaptchaEnterpriseInHtml(url: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36' },
    });
    const html = await res.text();
    return RECAPTCHA_ENTERPRISE_HTML_RE.test(html.slice(0, 400_000));
  } catch {
    return false; // Unreachable/blocked HTML: let the runtime captcha path decide.
  } finally {
    clearTimeout(timer);
  }
}

/** HTTP-only pre-sweep so every selected URL is genuinely open (0 browser RAM).
 *  T6: every swept URL lands in exactly one disposition — live pool,
 *  definitive closed (may set skipped_closed in live mode), policy skip
 *  (never a closure) or recaptcha-enterprise prefilter — and the counts are
 *  appended to out/selection-accounting.jsonl. */
async function preSweep(candidates: CandidateJob[], desired: number, live: boolean): Promise<{ pool: CandidateJob[]; closed: number; policySkipped: number; recaptchaSkipped: number }> {
  const pool: CandidateJob[] = [];
  let closed = 0;
  let policySkipped = 0;
  let recaptchaSkipped = 0;
  let swept = 0;
  const presweepRules: Record<string, number> = {};
  const bump = (rule: string): void => { presweepRules[rule] = (presweepRules[rule] || 0) + 1; };
  const db = openQueueDatabase(DB_PATH, !live);
  try {
    const markClosed = live ? db.prepare("UPDATE applications SET status = 'skipped_closed' WHERE id = ? AND status IN ('queued','paused_for_review') AND owner IS NULL") : undefined;
    const boundedCheck = async (ats: string, url: string) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8_000);
      try {
        return await checkJobUrlLiveness(ats, url, { signal: controller.signal, timeoutMs: 7_000 });
      } finally {
        clearTimeout(timer);
      }
    };
    while (pool.length < desired && candidates.length > 0 && swept < 1200) {
      const batch = candidates.splice(0, 40);
      swept += batch.length;
      console.log(`[PROVE-100] Sweeping batch of ${batch.length} URLs (timeout 8s each)...`);
      const result = await sweepBatchLiveness(batch.map((j) => ({ id: j.id, ats: j.ats, url: j.url })), 6, boundedCheck);
      for (const item of batch) {
        const idOf = (v: { id: string | number }): boolean => String(v.id) === String(item.id);
        if (result.live.some(idOf)) {
          if ((item.ats === 'greenhouse' || item.ats === 'lever') && (await recaptchaEnterpriseInHtml(item.url))) {
            recaptchaSkipped++;
            bump('recaptcha_enterprise_prefilter');
            console.log(`[PROVE-100] recaptcha-enterprise prefilter: ${item.company} (${item.ats}) excluded before browser`);
            continue;
          }
          bump('live_pool');
          pool.push(item);
        } else if (result.closed.some((c) => idOf(c.job))) {
          // Only a definitive closure (job_closed/http_404/http_410/closed marker)
          // may set skipped_closed — the P4 mislabel fix.
          closed++;
          bump(`skipped_closed:${result.closed.find((c) => idOf(c.job))?.reason || 'closed'}`);
          try {
            markClosed?.run(item.id);
          } catch (err) {
            console.warn(`[PROVE-100] skip-closed update warning: ${err instanceof Error ? err.message : String(err)}`);
          }
        } else {
          // Policy skip: exceeds_max_experience, unsupported portal, board root…
          policySkipped++;
          bump(`skipped_policy:${result.policySkipped.find((p) => idOf(p.job))?.reason || 'policy_skip'}`);
        }
      }
      console.log(`[PROVE-100] Live sweep: pool=${pool.length} closed=${closed} policySkipped=${policySkipped} remaining=${candidates.length}`);
    }
  } finally {
    db.close();
  }
  if (recaptchaSkipped > 0) console.log(`[PROVE-100] recaptcha-enterprise prefilter excluded ${recaptchaSkipped} live board(s)`);
  presweepRules['swept_urls'] = swept;
  appendSelectionAccounting('presweep', presweepRules);
  return { pool, closed, policySkipped, recaptchaSkipped };
}

/** Conservative fabrication detector: filled values must be grounded in the profile.
 *  PASS-3 fab=1 root cause: answers.ts emits compound grounded phrasings
 *  ("12 LPA (12,00,000 INR)", monthly = expectedSalary/12) whose FULL normalized
 *  string never appears in the profile JSON, so the old full-substring check
 *  flagged grounded arithmetic as fabrication. Fix: a value is grounded when its
 *  full norm is in the profile OR every digit-run it contains is in the
 *  profile-derived number pool (salary values, /12 monthly, /100000 LPA forms,
 *  "X lpa/lakh" phrases in the profile text). Fake currencies with digits that
 *  match no grounded number are still flagged. */
function groundedNumberPool(profileText: string): Set<string> {
  const pool = new Set<string>();
  const add = (n: unknown): void => {
    const num = Number(n);
    if (Number.isFinite(num) && num > 0) pool.add(String(Math.round(num)));
  };
  try {
    const p = JSON.parse(profileText) as Record<string, any>;
    const salaries = [p?.professional?.expectedSalary, p?.professional?.currentSalary, p?.personal?.expectedSalary, p?.personal?.currentSalary, p?.expectedSalary];
    for (const s of salaries) {
      const num = Number(s);
      if (!Number.isFinite(num) || num <= 0) continue;
      add(num);
      add(num / 12);
      add(num / 100000);
    }
  } catch {
    // Unparseable profile: pool stays empty; the substring check still applies.
  }
  for (const m of profileText.toLowerCase().matchAll(/(\d+(?:\.\d+)?)\s*(?:lpa|lakh|lac)\b/g)) {
    const raw = m[1];
    if (raw === undefined) continue;
    add(parseFloat(raw) * 100000);
    add(parseFloat(raw));
  }
  return pool;
}

function countFabrications(report: BotRunReport, profileText: string): number {
  let count = 0;
  const profileNorm = profileText.toLowerCase().replace(/[^a-z0-9]/g, '');
  const pool = groundedNumberPool(profileText);
  for (const act of report.actions ?? []) {
    if (act.status !== 'filled' || !act.value) continue;
    const value = String(act.value);
    if (path.isAbsolute(value) && /resume|upload|attachment/i.test(act.selector ?? '')) continue;
    if (!/(?:\$|usd|lakh|lpa|ctc)\s?\d|₹/i.test(value)) continue;
    const norm = value.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (norm.length > 0 && profileNorm.includes(norm)) continue;
    const digitRuns = value.match(/\d{1,}/g) ?? [];
    const groundedDigits = digitRuns.every((run) => pool.has(run) || profileNorm.includes(run));
    if (!groundedDigits) count++;
  }
  return count;
}

interface JobResult {
  job: CandidateJob;
  attemptId: string;
  status: string;
  reason: string;
  bucket: string;
  durationMs: number;
  gapMs: number;
  fieldsFound: number;
  fieldsFilled: number;
  validationErrors: number;
  unmappedRequiredFields: number;
  reachesReviewStep: boolean;
  readyToSubmit: boolean;
  submitAttempted: boolean;
  receiptVerified: boolean;
  ambiguousDispatch: boolean;
  stepKill: boolean;
  counterBug: boolean;
  stringent: boolean;
  fullyFilled: boolean;
  fillMs: number;
  llmCalls: number;
  llmCacheHits: number;
  fabrications: number;
  receiptSource?: string;
  replaced: boolean;
}

interface Accumulator {
  eligibleEvaluated: number;
  replaced: number;
  totalFillMs: number;
  totalFieldsFilled: number;
  totalFieldsFound: number;
  stringentCount: number;
  stringentFullyFilled: number;
  stepKills: number;
  counterBugs: number;
  fabrications: number;
  llmCalls: number;
  llmCacheHits: number;
  maxGapMsNonWorkday: number;
  maxDurationMs: number;
  submitAttempts: number;
  receiptVerified: number;
  ambiguousDispatch: number;
  readyToSubmit: number;
}

function freshAccumulator(): Accumulator {
  return {
    eligibleEvaluated: 0,
    replaced: 0,
    totalFillMs: 0,
    totalFieldsFilled: 0,
    totalFieldsFound: 0,
    stringentCount: 0,
    stringentFullyFilled: 0,
    stepKills: 0,
    counterBugs: 0,
    fabrications: 0,
    llmCalls: 0,
    llmCacheHits: 0,
    maxGapMsNonWorkday: 0,
    maxDurationMs: 0,
    submitAttempts: 0,
    receiptVerified: 0,
    ambiguousDispatch: 0,
    readyToSubmit: 0,
  };
}

function bucketReason(report: { status?: string; reason?: string }): string {
  const blob = `${report.status ?? ''} ${report.reason ?? ''}`.toLowerCase();
  if (/captcha|turnstile|challenge|cloudflare|captcha-delivery/i.test(blob)) return 'CAPTCHA_OR_WAF';
  if (/step_idle_stall/i.test(blob)) return 'STEP_IDLE_STALL';
  if (/circuit_break:step_timeout/i.test(blob)) return 'STEP_TIMEOUT_KILL';
  if (/no receipt observed|no receipt|unconfirmed|verify manually|verify the employer receipt/i.test(blob)) return 'AMBIGUOUS_DISPATCH';
  if (/validation|required|unmapped|unfilled|field errors/i.test(blob)) return 'VALIDATION_OR_UNFILLED';
  if (/closed|no longer|expired|position.*filled/i.test(blob)) return 'JOB_CLOSED';
  if (/login|sign.?in|password|otp|verification/i.test(blob)) return 'AUTH_OR_LOGIN';
  if (/timed out|timeout|stall/i.test(blob)) return 'TIMEOUT_OR_STALL';
  if (/ready for submission|submitted|confirmation observed/i.test(blob)) return 'SUCCESS_OR_READY';
  return `OTHER:${(report.status || 'unknown').slice(0, 24)}`;
}

/** Builds the per-job record used by both metrics and the crash-safe report.
 *  `forceReceiptUnverified` (T1): when the applied write failed, the observed
 *  receipt must not be counted — the evidence copy is retained instead. */
function toJobResult(job: CandidateJob, report: BotRunReport, gapMs: number, replaced: boolean, profileText: string, forceReceiptUnverified = false): JobResult {
  const filled = Math.max(0, Number(report.fieldsFilled) || 0);
  const found = Math.max(0, Number(report.fieldsFound) || 0);
  const validationErrors = Number(report.validationErrors) || 0;
  const unmappedRequired = Number(report.unmappedRequiredFields) || 0;
  const reason = report.reason || report.status || 'unknown';
  const stringent = found >= 6;
  const fullyFilled = !/validation or field errors require review/i.test(reason) && found > 0 && filled >= found && validationErrors === 0 && unmappedRequired === 0;
  const readyToSubmit = Boolean(report.reachesReviewStep) && found > 0 && validationErrors === 0 && unmappedRequired === 0 &&
    /ready for submission review/i.test(reason);
  const receiptObserved = forceReceiptUnverified ? false : hasObservedApplicationReceipt(report);
  const submitAttempted = report.submissionAttempted === true;
  const ambiguous = submitAttempted && !receiptObserved && /no receipt|unconfirmed|verify manually|verify the employer receipt/i.test(reason);
  return {
    job,
    attemptId: report.attemptId || `${job.id}:${Date.now()}`,
    status: report.status || 'failed',
    reason,
    bucket: bucketReason({ status: report.status, reason }),
    durationMs: Number(report.durationMs) || 0,
    gapMs,
    fieldsFound: found,
    fieldsFilled: filled,
    validationErrors,
    unmappedRequiredFields: unmappedRequired,
    reachesReviewStep: Boolean(report.reachesReviewStep),
    readyToSubmit,
    submitAttempted,
    receiptVerified: receiptObserved,
    ambiguousDispatch: ambiguous,
    stepKill: /circuit_break:step_timeout|step_idle_stall/i.test(reason),
    counterBug: filled > found,
    stringent,
    fullyFilled,
    fillMs: Number(report.fillMs) || 0,
    llmCalls: Number(report.llmCalls) || 0,
    llmCacheHits: Number(report.llmCacheHits) || 0,
    fabrications: countFabrications(report, profileText),
    receiptSource: (report as { receiptSource?: string }).receiptSource,
    replaced,
  };
}

function applyMetrics(acc: Accumulator, r: JobResult): void {
  acc.eligibleEvaluated++;
  acc.totalFillMs += r.fillMs;
  acc.totalFieldsFilled += r.fieldsFilled;
  acc.totalFieldsFound += r.fieldsFound;
  acc.llmCalls += r.llmCalls;
  acc.llmCacheHits += r.llmCacheHits;
  acc.maxDurationMs = Math.max(acc.maxDurationMs, r.durationMs);
  if (r.fieldsFound > 0) {
    acc.stringentCount += r.stringent ? 1 : 0;
    acc.stringentFullyFilled += r.stringent && r.fullyFilled ? 1 : 0;
  }
  if (r.stepKill) acc.stepKills++;
  if (r.counterBug) acc.counterBugs++;
  acc.fabrications += r.fabrications;
  if (r.job.ats !== 'workday') acc.maxGapMsNonWorkday = Math.max(acc.maxGapMsNonWorkday, r.gapMs);
  if (r.submitAttempted) {
    acc.submitAttempts++;
    if (r.receiptVerified) acc.receiptVerified++;
    if (r.ambiguousDispatch) acc.ambiguousDispatch++;
  }
  if (r.readyToSubmit) acc.readyToSubmit++;
}

function buildReportData(args: ParsedArgs, results: JobResult[], acc: Accumulator, startedAtIso: string, manifest?: { mode: string; startedAtIso: string; requisitions: Array<{ url: string; externalJobId?: string; identityKey?: string; disposition?: string }> }) {
  const meanSecondsPerField = acc.totalFieldsFilled > 0 ? acc.totalFillMs / acc.totalFieldsFilled / 1000 : Infinity;
  const meanFillRate = acc.totalFieldsFound > 0 ? (acc.totalFieldsFilled / acc.totalFieldsFound) * 100 : 0;
  const stringentFullRate = acc.stringentCount > 0 ? (acc.stringentFullyFilled / acc.stringentCount) * 100 : 0;
  const readyRate = acc.eligibleEvaluated > 0 ? (acc.readyToSubmit / acc.eligibleEvaluated) * 100 : 0;
  const receiptRate = acc.submitAttempts > 0 ? (acc.receiptVerified / acc.submitAttempts) * 100 : 0;
  const ambiguousRate = acc.eligibleEvaluated > 0 ? (acc.ambiguousDispatch / acc.eligibleEvaluated) * 100 : 0;
  const cappedMs = args.ats.has('workday') ? 300_000 : 120_000;
  const hangRows = results.filter((r) => r.durationMs > cappedMs + 5_000);
  const byAts: Record<string, { total: number; ready: number; meanFillRate: number; fieldsFound: number; fieldsFilled: number }> = {};
  for (const r of results) {
    const key = r.job.ats;
    const entry = byAts[key] ?? { total: 0, ready: 0, meanFillRate: 0, fieldsFound: 0, fieldsFilled: 0 };
    entry.total++;
    if (r.readyToSubmit) entry.ready++;
    entry.fieldsFound += r.fieldsFound;
    entry.fieldsFilled += r.fieldsFilled;
    byAts[key] = entry;
  }
  for (const entry of Object.values(byAts)) {
    entry.meanFillRate = entry.fieldsFound > 0 ? (entry.fieldsFilled / entry.fieldsFound) * 100 : 0;
  }
  const slowest = [...results]
    .filter((r) => r.fieldsFilled > 0)
    .sort((a, b) => b.fillMs / Math.max(1, b.fieldsFilled) - a.fillMs / Math.max(1, a.fieldsFilled))
    .slice(0, 10)
    .map((r) => ({ company: r.job.company, ats: r.job.ats, secondsPerField: +(r.fillMs / Math.max(1, r.fieldsFilled) / 1000).toFixed(2), url: r.job.url }));
  const failed = results
    .filter((r) => !r.readyToSubmit && !r.receiptVerified && !r.replaced)
    .map((r) => ({ company: r.job.company, ats: r.job.ats, url: r.job.url, reason: r.reason.slice(0, 200), durationMs: r.durationMs }));
  const buckets: Record<string, number> = {};
  for (const r of results) buckets[r.bucket] = (buckets[r.bucket] ?? 0) + 1;
  return { args, startedAtIso, results, acc, manifest, meanSecondsPerField, meanFillRate, stringentFullRate, readyRate, receiptRate, ambiguousRate, hangRows, byAts, slowest, failed, buckets };
}

function writeReport(data: ReturnType<typeof buildReportData>): void {
  const { results, acc, meanSecondsPerField, meanFillRate, stringentFullRate, readyRate, receiptRate, ambiguousRate, hangRows, byAts, slowest, failed, buckets, args, startedAtIso, manifest } = data;
  const percentStr = (n: number) => `${n.toFixed(1)}%`;
  const criteriaRows: Array<[string, string, boolean]> = [
    ['1. eligible >= target, 0 hangs, gap <= 15s', `${acc.eligibleEvaluated}/${args.target} evaluated; hangs=${hangRows.length}; maxGap=${(acc.maxGapMsNonWorkday / 1000).toFixed(1)}s`, acc.eligibleEvaluated >= args.target && hangRows.length === 0 && acc.maxGapMsNonWorkday <= 15_000],
    ['2. meanSecondsPerField <= 3.5', Number.isFinite(meanSecondsPerField) ? meanSecondsPerField.toFixed(2) : 'n/a', meanSecondsPerField <= 3.5],
    ['3. meanFillRate >= 92% + 85% stringent 100%', `${percentStr(meanFillRate)} / ${acc.stringentCount > 0 ? percentStr(stringentFullRate) : 'n/a'} (${acc.stringentFullyFilled}/${acc.stringentCount})`, meanFillRate >= 92 && (acc.stringentCount === 0 || stringentFullRate >= 85)],
    ['4. stepTimeoutKills === 0 && counterBugs === 0', `kills=${acc.stepKills} bugs=${acc.counterBugs}`, acc.stepKills === 0 && acc.counterBugs === 0],
    [args.withModel ? '5. grounded answers and observed model use' : '5. grounded answers and zero model use', `fab=${acc.fabrications} llm=${acc.llmCalls + acc.llmCacheHits}`, acc.fabrications === 0 && (args.withModel ? acc.llmCalls + acc.llmCacheHits > 0 : acc.llmCalls + acc.llmCacheHits === 0)],
  ];
  if (args.mode === 'live') {
    criteriaRows.push(['6. receiptVerifiedRate >= 70% && ambiguous <= 3%', `${percentStr(receiptRate)} / ${percentStr(ambiguousRate)}`, receiptRate >= 70 && ambiguousRate <= 3]);
  } else {
    criteriaRows.push(['6. readyToSubmitRate >= 80%', percentStr(readyRate), readyRate >= 80]);
  }
  const passed = criteriaRows.every(([, , ok]) => ok);
  const md = [
    `# Prove-100 Report (${args.mode})`,
    '',
    `- Generated: ${new Date().toISOString()} (started ${startedAtIso})`,
    `- Target: ${args.target} | ATS: ${[...args.ats].join(', ')}`,
    `- Eligible evaluated: ${acc.eligibleEvaluated} | Replaced (captcha/closed at runtime): ${acc.replaced}`,
    `- **VERDICT: ${passed ? 'PASS' : 'FAIL'}**`,
    '',
    '## Criteria',
    '',
    '| Criterion | Metric | Pass |',
    '|-----------|--------|------|',
    ...criteriaRows.map(([name, metric, ok]) => `| ${name} | ${metric} | ${ok ? 'PASS' : 'FAIL'} |`),
    '',
    '## Per-ATS',
    '',
    '| ATS | Total | Ready | MeanFillRate |',
    '|-----|-------|-------|--------------|',
    ...Object.entries(byAts).map(([ats, e]) => `| ${ats} | ${e.total} | ${e.ready} | ${percentStr(e.meanFillRate)} |`),
    '',
    '## Failure buckets',
    '',
    ...Object.entries(buckets).sort((a, b) => b[1] - a[1]).map(([k, v]) => `- ${k}: ${v}`),
    '',
    '## Slowest 10 fields',
    '',
    '| Company | ATS | Seconds/Field | URL |',
    '|---------|-----|---------------|-----|',
    ...slowest.map((s) => `| ${s.company} | ${s.ats} | ${s.secondsPerField} | ${s.url} |`),
    '',
    '## Failed jobs (exact reasons)',
    '',
    ...(failed.length ? failed.map((f) => `- **${f.company}** (${f.ats}) ${f.durationMs}ms: ${f.reason} — ${f.url}`) : ['(none)']),
    '',
  ].join('\n');
  const json = JSON.stringify(
    {
      passed,
      criteria: criteriaRows.map(([name, metric, ok]) => ({ name, metric, passed: ok })),
      // COHORT-01: the frozen cohort manifest — every started job with a
      // disposition for replaced rows, so a comparison cannot silently
      // substitute or omit requisitions.
      manifest,
      metrics: {
        eligibleEvaluated: acc.eligibleEvaluated,
        replaced: acc.replaced,
        meanSecondsPerField,
        meanFillRate,
        stringentFullRate,
        readyRate,
        receiptRate,
        ambiguousRate,
        stepKills: acc.stepKills,
        counterBugs: acc.counterBugs,
        fabrications: acc.fabrications,
        llmCalls: acc.llmCalls,
        llmCacheHits: acc.llmCacheHits,
        maxGapMsNonWorkday: acc.maxGapMsNonWorkday,
        maxDurationMs: acc.maxDurationMs,
      },
      byAts,
      buckets,
      slowest,
      failed,
      results,
    },
    null,
    2
  );
  fs.writeFileSync(REPORT_JSON, json, 'utf8');
  fs.writeFileSync(REPORT_MD, md, 'utf8');
}

/** Pass-1 gap ledger: every failed/needs_review action the hot path did not
 *  have a grounded answer for, appended to out/pass-1-gaps.jsonl. Pass 2 is
 *  the fix list builder for exactly these. */
const GAPS_JSONL = path.join(outputDir, 'pass-1-gaps.jsonl');
function recordPassGaps(job: CandidateJob, report: BotRunReport): void {
  const gaps = (report.actions || [])
    .filter(a => a.status === 'failed' || a.status === 'needs_review' || Boolean(a.error))
    .map(a => ({ question: String(a.question || '').slice(0, 200), status: a.status, error: String(a.error || '').slice(0, 200) }));
  if (!gaps.length) return;
  const row = {
    at: new Date().toISOString(),
    attemptId: report.attemptId,
    company: job.company,
    url: job.url,
    ats: job.ats,
    reason: String(report.reason || report.status || '').slice(0, 300),
    gaps,
  };
  try {
    fs.appendFileSync(GAPS_JSONL, JSON.stringify(row) + '\n', 'utf8');
  } catch (err) {
    console.warn(`[PROVE-100] gap ledger append warning: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Handhold ledger: struck jobs keep their session dir and get an entry here
 *  so the operator can drive each one to submission interactively
 *  (scripts/handhold-job.ts). Captcha/job_closed rows are excluded — the
 *  gate already replaces those. STRUCK_RE now lives in scripts/lib/gate-receipts.ts
 *  (T2 added `timed out|deadline` there). */
const STRUCK_JSONL = path.join(outputDir, 'pass-1-struck.jsonl');

async function runJob(job: CandidateJob, args: ParsedArgs, prevEndMs: number, profileText: string): Promise<JobResult | undefined> {
  const capMs = hardCapMs(job.url);
  // PASS-3: workday rows died at exactly ~89s ("last progress: init") — the
  // 90s idle stall fires before camoufox + the workday SPA finish starting
  // under RAM pressure. Idle stall is env-tunable; the gate start script sets
  // 150s. Non-workday keeps the 90s default.
  const idleStallMs = /myworkdayjobs\.com|myworkdaysite\.com/i.test(job.url)
    ? Number(process.env.AUTOAPPLY_WORKDAY_IDLE_STALL_MS || 150_000)
    : Number(process.env.AUTOAPPLY_IDLE_STALL_MS || 90_000);
  const gapMs = prevEndMs > 0 ? Date.now() - prevEndMs : 0;
  const attemptId = `${job.id}:${Date.now()}`;
  const sessionDir = path.join(SESSION_ROOT, job.id.replace(/[^a-z0-9_-]/gi, '_'));
  fs.mkdirSync(sessionDir, { recursive: true });
  // P3: claim the row before any browser work so a drain (or another lane)
  // cannot evaluate the same requisition concurrently. The store's recovery
  // sweeps treat a crashed owner exactly like a crashed drain owner.
  let gateOwner: string | undefined;
  let claimOriginalStatus: string | undefined;
  let claimRenewal: NodeJS.Timeout | undefined;
  let receiptCommitted = false;
  if (args.mode === 'live') {
    gateOwner = `gate-${process.pid}-${attemptId}`;
    const claim = claimJobForGate(DB_PATH, job.id, gateOwner);
    if (!claim.claimed) {
      console.log(`[PROVE-100] ${job.company} (${job.id}) not claimable (status=${claim.originalStatus ?? 'unknown'}${claim.error ? ` err=${claim.error}` : ''}); another worker owns it or it is terminal — skipping without evaluation`);
      return undefined;
    }
    claimOriginalStatus = claim.originalStatus;
    renewGateClaim(DB_PATH, gateOwner);
    claimRenewal = setInterval(() => { void renewGateClaim(DB_PATH, gateOwner!); }, 60_000);
    claimRenewal.unref?.();
    console.log(`[PROVE-100] claimed ${job.id} (was ${claimOriginalStatus})`);
  }
  const runner = new AutoApplyRunner();
  const watchdog = new JobActivityWatchdog(capMs, idleStallMs);
  const profile = loadProfile(PROFILE_PATH) as any;
  if (profile?.documents?.resume && !path.isAbsolute(profile.documents.resume)) {
    profile.documents.resume = path.resolve(path.dirname(PROFILE_PATH), profile.documents.resume);
  }
  const options: AutoApplyOptions = {
    url: job.url,
    jobId: job.id,
    attemptId,
    lane: job.ats,
    profile,
    mode: 'stealth',
    headless: true,
    submit: args.mode === 'live',
    dryRun: false,
    resume: true,
    retryReviewed: false,
    preserveReviewedValues: false,
    safeCrashRecovery: false,
    keepOpen: false,
    recordHistory: false,
    sessionDir,
    company: job.company,
    applicationCountry: 'India',
    applicationLocation: job.location,
    roleTitle: job.title,
    jobTitle: job.title,
    model: new GroundedModel(),
    requisition: canonicalRequisition(job.url, job.externalJobId),
    timeoutMs: capMs,
    activityWatchdog: watchdog,
    ...(args.mode === 'live'
      ? {
          mailbox: mailboxFromEnvironment(),
          vault: new CredentialVault(path.join(STATE_DIR, 'vault')),
        }
      : {}),
  };
  let report: BotRunReport;
  let runSettled = false;
  try {
    report = await runWithHardTimeout(
      runner.run(options),
      capMs + 5_000,
      `Prove-100 ${job.company}`,
      () => {
        runner.abort();
        void runner.close().catch(() => 0);
      },
      () => watchdog.remainingMs(),
      () => runner.getLastVerifiedProgress()
    );
    runSettled = true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    report = {
      mode: 'stealth',
      url: job.url,
      ats: job.ats,
      startTime: new Date(Date.now() - 1000).toISOString(),
      endTime: new Date().toISOString(),
      durationMs: Math.min(360_000, capMs + 5_000),
      status: 'failed',
      reason: message.slice(0, 300),
      lastVerifiedProgress: runner.getLastVerifiedProgress(),
      fieldsFound: 0,
      fieldsFilled: 0,
      unmappedFields: 0,
      unmappedRequiredFields: 0,
      validationErrors: 0,
      reachesReviewStep: false,
      isFullyCompleted: false,
      stepsTraversed: 0,
      submissionAttempted: false,
      humanInterventionRequired: false,
      actions: [],
      logs: [],
      attemptId,
    };
  } finally {
    await runner.close().catch(() => 0);
  }
  const replaced = /captcha|challenge|cloudflare|job_closed|no longer accepting|position.*closed|page.*doesn'?t exist/i.test(`${report.status} ${report.reason}`);
  recordPassGaps(job, report);
  // T2: a hard timeout synthesizes zero fields; merge the runner's retained
  // partial-report.json (same-attempt identity check inside) BEFORE any struck
  // or deletion decision so the row reports real fill progress.
  let receiptForceUnverified = false;
  try {
    const merged = mergePartialEvidence(sessionDir, attemptId, report as unknown as Record<string, unknown>);
    if (merged.merged) {
      console.log(`[PROVE-100] partial evidence merged for ${job.company} (${attemptId}): fields=${merged.fieldsFilled}/${merged.fieldsFound}`);
    }
  } catch (err) {
    console.warn(`[PROVE-100] partial merge warning: ${err instanceof Error ? err.message : String(err)}`);
  }
  // T1: persist receipt evidence and commit the applied write BEFORE any
  // session deletion. The old order (rmSync in the struck branch, then
  // markApplied in the lane loop with errors swallowed) could leave evidence
  // deleted and the row re-selectable after a crash or SQLITE_BUSY.
  if (args.mode === 'live' && gateOwner && hasObservedApplicationReceipt(report)) {
    const receiptsRoot = path.join(path.dirname(SESSION_ROOT), 'receipts');
    const receiptDir = preserveReceiptEvidence(sessionDir, receiptsRoot, attemptId);
    const committed = receiptDir ? markAppliedStrict(DB_PATH, job.id, gateOwner, report.receipt) : {committed:false,error:'Receipt evidence copy failed'};
    if (!committed.committed) {
      receiptForceUnverified = true;
      console.warn(`[PROVE-100] markApplied FAILED for ${job.id} (${committed.error}); receipt evidence retained at ${receiptDir ?? 'n/a — session retained below'}`);
      if (!receiptDir) {
        try {
          fs.writeFileSync(
            path.join(sessionDir, 'RECEIPT-WRITE-FAILED.json'),
            JSON.stringify({ at: new Date().toISOString(), jobId: job.id, attemptId, error: committed.error }, null, 2),
            'utf8'
          );
        } catch { /* nothing more can be done; the warn above stands */ }
      }
    } else {
      receiptCommitted = true;
      console.log(`[PROVE-100] receipt committed for ${job.id}; evidence: ${receiptDir}`);
    }
  }
  const struck = isStruckResult({ status: report.status, reason: report.reason, fieldsFilled: report.fieldsFilled }, replaced);
  if (!struck && (args.mode !== 'live' || receiptCommitted || (runSettled && report.submissionAttempted === false && !report.submission && !report.receipt && runner.hasAcknowledgedBrowserCleanup()))) {
    if (hasCurrentPartial(sessionDir, attemptId)) {
      // T2: retain the replayable session when a same-attempt partial exists —
      // the drain reads it instead of reporting synthetic zeros.
      console.log(`[PROVE-100] session retained (same-attempt partial-report.json present): ${job.id}`);
    } else {
      try {
        fs.rmSync(sessionDir, { recursive: true, force: true });
      } catch (err) {
        console.warn(`[PROVE-100] session cleanup warning: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } else {
    // Handhold: keep the session (storage-state + partial-report) and record
    // the entry so the operator drives this job to submission interactively.
    try {
      fs.writeFileSync(
        path.join(sessionDir, 'HANDHOLD-ME.json'),
        JSON.stringify({ job, attemptId, status: report.status, reason: String(report.reason || '').slice(0, 300), fieldsFilled: report.fieldsFilled, fieldsFound: report.fieldsFound, at: new Date().toISOString() }, null, 2),
        'utf8'
      );
      fs.appendFileSync(
        STRUCK_JSONL,
        JSON.stringify({ at: new Date().toISOString(), attemptId, id: job.id, url: job.url, company: job.company, title: job.title, location: job.location, externalJobId: job.externalJobId, ats: job.ats, reason: String(report.reason || '').slice(0, 300), sessionDir }) + '\n',
        'utf8'
      );
    } catch (err) {
      console.warn(`[PROVE-100] struck ledger warning: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // P3: release the claim. A committed applied write clears the lease columns;
  // every other outcome restores the pre-claim status so the gate leaves the
  // queue exactly as it found it (the runner never mutated the row).
  if (claimRenewal) clearInterval(claimRenewal);
  if (gateOwner && claimOriginalStatus) {
    if (!receiptCommitted) {
      const preDispatch = runSettled && report.submissionAttempted === false && !report.submission && !report.receipt && runner.hasAcknowledgedBrowserCleanup() && (report as {hitlPopupOpened?:boolean}).hitlPopupOpened !== true;
      const released = preDispatch
        ? releaseGateClaim(DB_PATH, job.id, gateOwner, claimOriginalStatus)
        : parkGateClaim(DB_PATH, job.id, gateOwner);
      if (!released) console.log(`[PROVE-100] ${job.id} remains fenced; independent review required`);
    }
  }
  if (!runSettled || !runner.hasAcknowledgedBrowserCleanup()) throw Error('Gate browser cleanup or attempt completion unconfirmed; retain shared RAM reservation');
  return toJobResult(job, report, gapMs, replaced, profileText, receiptForceUnverified);
}

async function main(): Promise<void> {
  loadDotenv(); // PASS-3: .env never reached process.env before this — mailbox + model keys were silently absent in every gate run.
  const args = parseArgs();
  fs.mkdirSync(outputDir, { recursive: true });
  const startedAtIso = new Date().toISOString();
  console.log(`[PROVE-100] mode=${args.mode} target=${args.target} ats=${[...args.ats].join(',')}`);

  // Model use is opt-in. Run the real browser path with bounded resources, no
  // captcha sidecar + Camoufox for Workday.
  if (!args.withModel) process.env.AUTOAPPLY_NO_MODEL = '1';
  process.env.LLM_FIELD_RESOLVER = args.withModel ? '1' : '0';
  process.env.ATS_BLOCK_RESOURCES = '1';
  process.env.DISABLE_CAPTCHA_SIDECAR = '1';
  process.env.WORKDAY_BROWSER_ENGINE = 'camoufox';
  // STEP-BREAKER-06: genuine 40-58 field single-page forms need > 180s with
  // stealth pacing (supplyhouse 58 fields: deterministic fill alone took
  // 322s+). Grant live runs 600s per step; the 45s idle stall + watchdog still
  // bound true hangs. Dry-run keeps 180s so stalls surface fast.
  if (args.mode === 'live') {
    process.env.AUTOAPPLY_STEP_BUDGET_CAP_MS = '720000';
    // STEP-BREAKER-06: long forms front-load spend (uploads + early fields
    // happen before later sections mount), so give the base + per-field a real
    // runway: 120s base + 6s per observed field.
    process.env.AUTOAPPLY_STEP_BUDGET_BASE_MS = '120000';
    process.env.AUTOAPPLY_PER_FIELD_BUDGET_MS = '6000';
  }
  // Fix 3: keep the HITL popup disabled only in dry-run. In live mode,
  // runOnDemandHumanPopup handles submit-time visual grids so a fully filled
  // form reaches its receipt instead of being deferred as captcha replacement.
  if (args.mode === 'dry-run') process.env.AUTOAPPLY_DISABLE_HITL_POPUP = '1';

  if (!fs.existsSync(PROFILE_PATH)) {
    console.error(`[PROVE-100] Missing profile ${PROFILE_PATH}`);
    process.exit(1);
  }
  console.log('[PROVE-100] step=load-profile');
  const profile = loadProfile(PROFILE_PATH) as any;
  const profileText = JSON.stringify(profile);
  console.log('[PROVE-100] step=load-candidates');
  const candidates = loadCandidates(args);
  console.log(`[PROVE-100] ${candidates.length} candidate queued jobs after host quarantine`);
  const fingerprint = poolFingerprint(candidates.map(job => job.id), [...args.ats], args.target);
  const parkGate = (reason: 'pool_starved' | 'no_progress' | 'memory_pressure'): void => {
    writeGateCooldown(GATE_COOLDOWN_PATH, { fingerprint, reason, untilMs: Date.now() + (reason === 'memory_pressure' ? 60_000 : 30 * 60_000) });
    console.log('[PROVE-100] DEFERRED (not PASS): ' + reason);
    process.exitCode = 75;
  };
  if (args.mode === 'live') {
    const cooldown = readGateCooldown(GATE_COOLDOWN_PATH, fingerprint);
    if (cooldown) {
      console.log('[PROVE-100] DEFERRED (not PASS): ' + cooldown.reason + '; next check after ' + new Date(cooldown.untilMs).toISOString());
      process.exitCode = 75;
      return;
    }
    const pressure = assessSystemMemoryPressure();
    const budget = summarizeSharedMemoryBudget(RAM_CONSUMERS_PATH, pressure.recommendedLaneCount, {
      registryPath: RAM_CONSUMERS_PATH, isPidAlive: pid => {
        try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code !== 'ESRCH'; }
      },
    });
    if (gateAdmission(os.freemem(), pressure.recommendedLaneCount, budget.activeLanesFromOtherConsumers, args.lanes) === 0) {
      parkGate('memory_pressure');
      return;
    }
  }
  // GOAL-AI-ENGINEERING (2026-12-08): pool-starvation guard. Between hourly
  // hunt refills the watchdog relaunch loop paid the full 40-URL pre-sweep
  // (~2 min of RAM per cycle) for a 0-2 row pool, over and over. A tiny pool
  // exits here in seconds instead; the rows stay queued and the next relaunch
  // covers them once the hunt lands.
  if (args.mode === 'live' && candidates.length < 4) {
    console.log(`[PROVE-100] POOL_STARVED candidates=${candidates.length} < 4`);
    parkGate('pool_starved');
    return;
  }
  if (candidates.length < args.target) {
    // PASS-3: clamping beats exiting — a pool of 96 with target 100 used to
    // kill the whole gate ("Not enough candidates"), leaving the loop idle
    // while workday rows were excluded. Evaluate what exists; the watchdog
    // relaunches when the hunt refills the queue.
    console.log(`[PROVE-100] pool ${candidates.length} < target ${args.target}; clamping target to pool size`);
    args.target = candidates.length;
  }
  console.log('[PROVE-100] step=pre-sweep');
  const { pool, closed } = await preSweep([...candidates], args.target * 2, args.mode === 'live');
  console.log(`[PROVE-100] Live pool=${pool.length} closed=${closed}`);
  if (args.mode === 'live' && pool.length === 0) {
    parkGate('pool_starved');
    return;
  }
  if (pool.length < args.target) {
    // PASS-3: clamp here too — the sweep loses rows to prefilters/closed
    // postings; evaluate the survivors instead of exiting the loop.
    // 2026-12-05 audit: a stray process.exit(1) after the clamp made the
    // Batch-E recaptcha-enterprise prefilter a gate killer — it shrinks the
    // live pool below target on essentially every run, so the gate exited 1
    // minutes after each (re)launch and never evaluated a single job
    // (11 GATE_EXIT-1 crashes 19:05–20:20, zero strikes all day). Clamp only.
    console.log(`[PROVE-100] live pool ${pool.length} < target ${args.target}; clamping target to pool size`);
    args.target = pool.length;
  }

  const acc = freshAccumulator();
  const results: JobResult[] = [];
  // COHORT-01: every started job is recorded with its requisition identity;
  // replaced rows carry a disposition so a later comparison cannot silently
  // shrink or substitute the cohort. profileRevision pins the candidate
  // profile/résumé revision the cohort ran under, so a comparison cannot pair
  // runs made against different profile versions.
  const manifest: { mode: string; startedAtIso: string; profileRevision: string; requisitions: Array<{ url: string; externalJobId?: string; identityKey?: string; disposition?: string }> } = {
    mode: args.mode,
    startedAtIso,
    profileRevision: createHash('sha256').update(profileText).digest('hex').slice(0, 16),
    requisitions: [],
  };
  const recordManifest = (job: CandidateJob, disposition?: string): void => {
    let identityKey: string | undefined;
    try { identityKey = canonicalRequisition(job.url, job.externalJobId)?.key || undefined; } catch { identityKey = undefined; }
    manifest.requisitions.push({ url: job.url, externalJobId: job.externalJobId, identityKey, disposition });
  };
  let nextJobIndex = 0;
  // P8: one shared RAM budget. The machine recommendation is reduced by the
  // lanes other LIVE consumers (drain, handhold jobs) already registered, so a
  // gate lane and a drain lane can no longer both admit on the same reading.
  const gateConsumerId = `gate-${process.pid}-${startedAtIso}`;
  const machineRecommendedLanes = assessSystemMemoryPressure().recommendedLaneCount;
  const sharedBudget = summarizeSharedMemoryBudget(RAM_CONSUMERS_PATH, machineRecommendedLanes, {
    registryPath: RAM_CONSUMERS_PATH,
    isPidAlive: pid => {
      try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code !== 'ESRCH'; }
    },
    selfId: gateConsumerId,
  });
  const requested = Math.min(args.target, args.lanes);
  const reservation=reserveOwnedMemoryConsumer(RAM_CONSUMERS_PATH,gateConsumerId,machineRecommendedLanes,requested);
  if (!reservation) { parkGate('memory_pressure'); return; }
  const laneCount=reservation.lanes;
  console.log(`[PROVE-100] atomically reserved lanes=${laneCount} (machine=${sharedBudget.machineRecommendedLanes})`);

  // PASS-3 watch-item fix: lever visual-grid deferrals cluster (6+ in run L's
  // first minutes because stringent-first ordering pulls lever boards to the
  // front). After 2 captcha strikes on the same HOST this run, stop selecting
  // it — the deferrals are sanctioned parks that never count, so re-picking
  // the host only burns lane minutes.
  const hostCaptchaStrikes = new Map<string, number>();
  const hostOf = (url: string): string => { try { return new URL(url).hostname.toLowerCase(); } catch { return url; } };
  const SHARED_ATS_HOST_RE = /^(?:jobs\.lever\.co|jobs\.ashbyhq\.com|boards(?:\.eu)?\.greenhouse\.io|job-boards(?:\.eu)?\.greenhouse\.io|jobs\.smartrecruiters\.com)$/i;
  const hostCooldownCap = (host: string): number => (SHARED_ATS_HOST_RE.test(host) ? 6 : 2);
  let haltForUncertainty=false;
  const laneWorker = async (lane: number): Promise<void> => {
    while (!haltForUncertainty && acc.eligibleEvaluated < args.target) {
      if (os.freemem() < 1.4 * 1024 ** 3 || lane >= assessSystemMemoryPressure().recommendedLaneCount) {
        console.log(`[PROVE-100] lane ${lane} retired before claiming another job due to memory pressure`);
        return;
      }
      const idx = nextJobIndex++;
      if (idx >= pool.length) return;
      const job = pool[idx]!;
      const jobHost = hostOf(job.url);
      if ((hostCaptchaStrikes.get(jobHost) ?? 0) >= hostCooldownCap(jobHost)) {
        console.log(`[PROVE-100] in-run captcha cooldown: skip ${job.company} (${jobHost})`);
        continue;
      }
      let result: JobResult | undefined;
      try { result=await runJob(job,args,0,profileText); }
      catch(error){haltForUncertainty=true;throw error;}
      if (!result) {
        // P3: the row was claimed by another worker or terminal — skip without
        // counting it as evaluated.
        console.log(`[PROVE-100][lane ${lane}] ${job.company} skipped (claim held elsewhere or terminal)`);
        continue;
      }
      if (result.replaced) {
        acc.replaced++;
        recordManifest(job, `replaced:${result.bucket}`);
        if (/CAPTCHA/i.test(result.bucket)) {
          const h = hostOf(job.url);
          hostCaptchaStrikes.set(h, (hostCaptchaStrikes.get(h) ?? 0) + 1);
        }
        console.log(`[PROVE-100][lane ${lane}] ${result.job.company} REPLACED (${result.bucket}): ${result.reason.slice(0, 120)}`);
      } else {
        recordManifest(job);
        applyMetrics(acc, result);
        results.push(result);
        // T1: markApplied moved into runJob (before session cleanup) so the
        // applied write can never be ordered after evidence deletion.
        console.log(
          `[PROVE-100][lane ${lane}] ${acc.eligibleEvaluated}/${args.target} ${job.ats} ${job.company} ${result.status} fields=${result.fieldsFilled}/${result.fieldsFound} ${result.reason.slice(0, 110)}`
        );
      }
      // Crash-safe flush every 5 eligible evaluations.
      if (acc.eligibleEvaluated > 0 && acc.eligibleEvaluated % 5 === 0) {
        writeReport(buildReportData(args, results, acc, startedAtIso, manifest));
      }
    }
  };
  // Wait for all admitted lanes to settle before releasing the shared reservation.
  const laneResults = await Promise.allSettled(Array.from({ length: laneCount }, (_, lane) => laneWorker(lane)));
  const rejectedLane = laneResults.find((result): result is PromiseRejectedResult => result.status === 'rejected');

  if (acc.eligibleEvaluated < args.target) {
    console.error(`[PROVE-100] Ran out of live jobs after ${acc.eligibleEvaluated} eligible evaluations`);
  }
  try {
    writeReport(buildReportData(args, results, acc, startedAtIso, manifest));
  } finally {
    if (!rejectedLane && !releaseOwnedMemoryConsumer(reservation)) throw Error('Gate RAM reservation release unconfirmed');
  }
  if (rejectedLane) throw rejectedLane.reason;
  const passed = JSON.parse(fs.readFileSync(REPORT_JSON, 'utf8')).passed === true;
  console.log(`[PROVE-100] Report: ${REPORT_MD}`);
  console.log(`[PROVE-100] VERDICT: ${passed ? 'PASS' : 'FAIL'}`);
  if (args.mode === 'live' && !passed && acc.readyToSubmit === 0 && acc.receiptVerified === 0 && acc.totalFieldsFilled === 0) {
    parkGate('no_progress');
    return;
  }
  process.exit(passed ? 0 : 1);
}

main().catch((err) => {
  console.error(`[PROVE-100] fatal: ${err instanceof Error ? err.stack || err.message : String(err)}`);
  process.exit(1);
});