// scripts/dashboard-server.ts
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isTrustedDashboardRequest } from '../src/autoapply/dashboard-access.js';
import { buildLiveDashboardTelemetrySnapshot } from '../src/autoapply/dashboard-telemetry-snapshot.js';
import { ingestHumanCorrectionFromExtension, resolveDomFieldsForExtensionBrain } from '../src/autoapply/extension-brain-adapter.js';
import { loadProfile } from '../src/autoapply/profile.js';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { exec, execFile, execSync, spawn } from 'node:child_process';
import { GroundedModel, configuredModelProviders } from '../src/autoapply/grounded-model.js';
import { readJobRunHistory, type JobRunHistoryEntry } from '../src/autoapply/run-history.js';
import { syncGitHubActionsPillars } from './sync-github-actions-pillars.js';
import { executeFullDatabaseRecovery } from './recover-gen100-103-jobs.js';
import { runOutreachBatch } from './send-outreach-batch.js';
import { getDoctorStatus } from '../src/autoapply/health-and-ram-watchdog.js';
import { loadInboxLifecycleEvents } from '../src/autoapply/inbox-lifecycle-tracker.js';
import { recordLearnedSuccess, penalizeLearnedRuleOnValidationFailure, loadSemanticMemory } from '../src/autoapply/self-learning.js';
import { generateDailyExecutiveDigest } from './generate-daily-executive-digest.js';

const PORT = Number(process.env.AUTOAPPLY_DASHBOARD_PORT || 4321);
const LOG_PATH = path.resolve('out/hourly-daemon.log');
const SCOREBOARD_PATH = path.resolve('state/autoapply/portal-review/park-issues-scoreboard.json');
const LOCK_PATH = path.resolve('state/autoapply/portal-review/worker.lock');
const OUTREACH_PATH = path.resolve('state/autoapply/portal-review/outreach-leads.json');
const QUEUE_SUMMARY_PATH = path.resolve('state/autoapply/portal-review/queue-summary.json');
const OVERNIGHT_REPORT_PATH = path.resolve('state/autoapply/portal-review/overnight-improvement-report.json');
const IN_FLIGHT_PATH = path.resolve('state/autoapply/portal-review/in-flight-checkpoint.json');
const HOURLY_DISCOVERIES_PATH = path.resolve('state/autoapply/portal-review/hourly-discoveries.jsonl');
const LAST_SYNC_PATH = path.resolve('state/autoapply/portal-review/last-discovery-sync.json');
// Phase A and the GitHub pillar sync publish separate markers so neither can
// reset the other's timestamp; report the newest discovery activity.
const SYNC_MARKER_PATHS = [
  path.resolve('state/autoapply/portal-review/last-phase-a-sync.json'),
  LAST_SYNC_PATH,
  path.resolve('state/autoapply/portal-review/last-pillar-sync.json'),
];
const SQLITE_DB_PATH = path.resolve('state/autoapply/portal-review/queue.sqlite');

let cachedErrorsData: any = null;
let lastErrorsMs = 0;

function buildAuditWindowPayload(hoursRaw: number) {
  const hours = Math.min(168, Math.max(0.25, Number(hoursRaw) || 4));
  const rhPath = path.resolve('state/autoapply/portal-review/run-history.jsonl');
  const nowMs = Date.now();
  const curStartMs = nowMs - hours * 3600_000;
  const prevStartMs = nowMs - 2 * hours * 3600_000;
  const curRows: any[] = [];
  const prevRows: any[] = [];
  if (fs.existsSync(rhPath)) {
    for (const line of fs.readFileSync(rhPath, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line);
        const t = Date.parse(r.finishedAt || r.startedAt || '');
        if (!Number.isFinite(t)) continue;
        if (t >= curStartMs && t <= nowMs + 60_000) curRows.push(r);
        else if (t >= prevStartMs && t < curStartMs) prevRows.push(r);
      } catch {}
    }
  }
  const applied = curRows.filter(r => r.status === 'applied' || r.status === 'submitted');
  const priorApplied = prevRows.filter(r => r.status === 'applied' || r.status === 'submitted');
  const errKey = (r: any) => `[${r.provider || 'unknown'}] ${r.status || '?'} :: ${String(r.reason || r.lastVerifiedProgress || 'unknown').slice(0, 95)}`;
  const countErrs = (rows: any[]) => {
    const m = new Map<string, number>();
    for (const r of rows) {
      if (r.status === 'applied' || r.status === 'submitted' || r.status === 'skipped') continue;
      const k = errKey(r);
      m.set(k, (m.get(k) || 0) + 1);
    }
    return m;
  };
  const curErrs = countErrs(curRows);
  const prevErrs = countErrs(prevRows);
  const newErrors: Array<{ key: string; count: number }> = [];
  const persistentErrors: Array<{ key: string; count: number; prev: number; delta: number }> = [];
  const resolvedErrors: Array<{ key: string; prev: number }> = [];
  for (const [key, count] of curErrs.entries()) {
    const prev = prevErrs.get(key) || 0;
    if (prev === 0) newErrors.push({ key, count });
    else persistentErrors.push({ key, count, prev, delta: count - prev });
  }
  for (const [key, prev] of prevErrs.entries()) {
    if (!curErrs.has(key)) resolvedErrors.push({ key, prev });
  }
  newErrors.sort((a, b) => b.count - a.count);
  persistentErrors.sort((a, b) => b.count - a.count);
  resolvedErrors.sort((a, b) => b.prev - a.prev);
  const pct = (arr: number[], q: number) => {
    if (!arr.length) return 0;
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor((s.length - 1) * q))]!;
  };
  const byAts = new Map<string, any[]>();
  for (const r of curRows) {
    const k = r.provider || 'unknown';
    if (!byAts.has(k)) byAts.set(k, []);
    byAts.get(k)!.push(r);
  }
  const atsHealth = [...byAts.entries()].sort((a, b) => b[1].length - a[1].length).map(([ats, rows]) => {
    const durs = rows.map(r => (r.durationMs || 0) / 1000).filter(x => x > 0);
    return { ats, total: rows.length, applied: rows.filter(r => r.status === 'applied' || r.status === 'submitted').length, p50s: Math.round(pct(durs, 0.5)), p95s: Math.round(pct(durs, 0.95)), maxs: Math.round(pct(durs, 1)), timeouts: rows.filter(r => /watchdog|timeout|cancelled/i.test(r.reason || '')).length };
  });
  return { hours, currentTotal: curRows.length, currentApplied: applied.length, priorTotal: prevRows.length, priorApplied: priorApplied.length, appliedItems: [...applied].reverse().slice(0, 40), newErrors: newErrors.slice(0, 20), persistentErrors: persistentErrors.slice(0, 25), resolvedErrors: resolvedErrors.slice(0, 20), atsHealth };
}

function buildFieldGapsPayload() {
  const gapPath = path.resolve('out/field-gaps.jsonl');
  const agg = new Map<string, { ats: string; label: string; kind: string; count: number; sampleCompany: string; error: string }>();
  const recentRuns: any[] = [];
  if (fs.existsSync(gapPath)) {
    const lines = fs.readFileSync(gapPath, 'utf8').split(/\r?\n/).filter(Boolean).slice(-250);
    for (const line of lines) {
      try {
        const rec = JSON.parse(line);
        recentRuns.push({ ts: rec.ts, ats: rec.ats, company: rec.company, url: rec.url, step: rec.step, fieldsFilled: rec.fieldsFilled, fieldsFound: rec.fieldsFound, failedCount: (rec.failedActions || []).length, invalidCount: (rec.domGapFields || []).filter((d: any) => d.invalid).length });
        for (const f of rec.failedActions || []) {
          const lbl = String(f.question || '').trim().slice(0, 110);
          if (!lbl) continue;
          const k = `${rec.ats}|failed|${lbl}`;
          const prev = agg.get(k);
          if (prev) prev.count++;
          else agg.set(k, { ats: rec.ats || '?', label: lbl, kind: 'missing_answer', count: 1, sampleCompany: rec.company || '', error: f.error || 'Required answer is missing' });
        }
        for (const d of rec.domGapFields || []) {
          if (!d.invalid) continue;
          const lbl = String(d.label || d.name || '(blank)').trim().slice(0, 110);
          const k = `${rec.ats}|dom|${d.tag}[${d.type}]|${lbl}`;
          const prev = agg.get(k);
          if (prev) prev.count++;
          else agg.set(k, { ats: rec.ats || '?', label: lbl, kind: `${d.tag}[${d.type}]`, count: 1, sampleCompany: rec.company || '', error: d.validationMessage || 'DOM invalid' });
        }
      } catch {}
    }
  }
  return { topGaps: [...agg.values()].sort((a, b) => b.count - a.count).slice(0, 40), recentRuns: recentRuns.reverse().slice(0, 25) };
}

function buildOpsStatusPayload() {
  try { (process as any).loadEnvFile?.(); } catch {}
  const providers = configuredModelProviders().map(p => ({ name: p.name, rpmLimit: p.rpmLimit || 60, rpdLimit: p.rpdLimit || 1000 }));
  let cacheEntries = 0;
  const cachePath = path.resolve('state/autoapply/portal-review/grounded-model-cache.json');
  if (fs.existsSync(cachePath)) {
    try { cacheEntries = Object.keys(JSON.parse(fs.readFileSync(cachePath, 'utf8')) || {}).length; } catch {}
  }
  const resDir = path.resolve('state/autoapply/resumes');
  const resumes: Array<{ name: string; sizeKb: number; sha256: string; updatedAt: string }> = [];
  let runtimePdfCount = 0;
  if (fs.existsSync(resDir)) {
    for (const f of fs.readdirSync(resDir).filter(x => x.endsWith('.pdf')).sort()) {
      const fp = path.join(resDir, f);
      const buf = fs.readFileSync(fp);
      const st = fs.statSync(fp);
      resumes.push({ name: f, sizeKb: Math.round(buf.length / 102.4) / 10, sha256: createHash('sha256').update(buf).digest('hex').slice(0, 12), updatedAt: st.mtime.toISOString() });
    }
    const rtDir = path.join(resDir, 'runtime');
    if (fs.existsSync(rtDir)) { try { runtimePdfCount = fs.readdirSync(rtDir).length; } catch {} }
  }
  let ghSafeRequeueCount = 0;
  const statusCounts: Record<string, number> = {};
  if (fs.existsSync(SQLITE_DB_PATH)) {
    try {
      const db = new DatabaseSync(SQLITE_DB_PATH, { open: true, readOnly: true });
      for (const r of db.prepare('SELECT status, COUNT(*) AS c FROM applications GROUP BY status').all() as Array<{ status: string; c: number }>) statusCounts[r.status] = r.c;
      const ghRows = db.prepare("SELECT last_error, payload FROM applications WHERE normalized_url LIKE '%greenhouse%' AND status = 'paused_for_review'").all() as Array<{ last_error: string | null; payload: string }>;
      for (const r of ghRows) {
        try {
          const p = JSON.parse(r.payload || '{}');
          if (p.submissionAttempted === true || p.receiptVerified === true || p.submission?.attempted === true) continue;
          if (Number(p.fieldsFilled ?? p.report?.fieldsFilled ?? 0) !== 0) continue;
          const rk = String(p.reviewKind ?? p.report?.reviewKind ?? '');
          const rsn = String(p.reason ?? p.reviewReason ?? p.error ?? p.lastError ?? r.last_error ?? '');
          if (rk === 'challenge' || /captcha/i.test(rsn)) ghSafeRequeueCount++;
        } catch {}
      }
      db.close();
    } catch {}
  }
  return {
    ram: { totalGb: Number((os.totalmem() / 1e9).toFixed(1)), freeGb: Number((os.freemem() / 1e9).toFixed(1)), nodeRssMb: Math.round(process.memoryUsage().rss / 1e6), cpus: os.cpus().length },
    llm: { providers, cacheEntries },
    resumes: { fallbackCount: resumes.length, uniqueHashes: new Set(resumes.map(r => r.sha256)).size, runtimeDirs: runtimePdfCount, files: resumes },
    queue: { statusCounts, ghSafeRequeueCount },
  };
}

export function getOvernightErrorsData() {
  const now = Date.now();
  if (cachedErrorsData && now - lastErrorsMs < 2000) {
    return cachedErrorsData;
  }
  try {
    if (fs.existsSync(OVERNIGHT_REPORT_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(OVERNIGHT_REPORT_PATH, 'utf8'));
      cachedErrorsData = parsed;
      lastErrorsMs = now;
      return parsed;
    }
  } catch {}
  return cachedErrorsData || { topFailureCategories: [], topUnknownQuestions: [], missedButtonStalls: [] };
}

export function getExtensionBrainData(
  memoryPath = path.resolve('state/autoapply/portal-review/semantic-memory.json'),
  candidatePath = path.resolve('state/autoapply/portal-review/candidate.json'),
  resumesDir = path.resolve('state/autoapply/resumes')
) {
  const semanticMemory = loadSemanticMemory(memoryPath);
  let candidateSummary: any = null;
  if (fs.existsSync(candidatePath)) {
    try {
      const fullCandidate = JSON.parse(fs.readFileSync(candidatePath, 'utf8'));
      candidateSummary = {
        personal: fullCandidate.personal,
        education: fullCandidate.education,
        experience: fullCandidate.experience?.map((e: any) => ({
          title: e.title,
          company: e.company,
          location: e.location,
          startDate: e.startDate,
          endDate: e.endDate,
        })),
        skills: fullCandidate.skills,
        workAuthorization: fullCandidate.workAuthorization,
        eeo: fullCandidate.eeo,
      };
    } catch {}
  }

  let resumePaths: string[] = [];
  if (fs.existsSync(resumesDir)) {
    try {
      resumePaths = fs.readdirSync(resumesDir)
        .filter(f => f.endsWith('.pdf') || f.endsWith('.docx'))
        .map(f => path.join(resumesDir, f));
    } catch {}
  }

  return {
    semanticMemory,
    candidateSummary,
    resumePaths,
    ruleCount: Object.keys(semanticMemory).length,
    updatedAt: new Date().toISOString(),
  };
}

let cachedHourlyJobsData: any = null;
let lastHourlyJobsMs = 0;

export function getHourlyJobsData() {
  const now = Date.now();
  if (cachedHourlyJobsData && now - lastHourlyJobsMs < 1500) {
    return cachedHourlyJobsData;
  }
  const oneHourAgo = now - 3600_000;
  const oneDayAgo = now - 86400_000;

  let lastSyncAt = '';
  for (const markerPath of SYNC_MARKER_PATHS) {
    if (!fs.existsSync(markerPath)) continue;
    try {
      const syncInfo = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
      const candidate = typeof syncInfo?.lastSyncAt === 'string' ? syncInfo.lastSyncAt : '';
      if (candidate && Date.parse(candidate) > (Date.parse(lastSyncAt) || 0)) lastSyncAt = candidate;
    } catch {}
  }
  if (!lastSyncAt) lastSyncAt = new Date().toISOString();

  const hourlyItems: any[] = [];
  if (fs.existsSync(HOURLY_DISCOVERIES_PATH)) {
    try {
      const lines = fs.readFileSync(HOURLY_DISCOVERIES_PATH, 'utf8').trim().split(/\r?\n/).filter(Boolean);
      for (const line of lines.slice(-300).reverse()) {
        try {
          hourlyItems.push(JSON.parse(line));
        } catch {}
      }
    } catch {}
  }

  if (hourlyItems.length < 50 && fs.existsSync(SQLITE_DB_PATH)) {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(SQLITE_DB_PATH, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 15000;');
      const rows = db.prepare("SELECT id, normalized_url, status, payload FROM applications WHERE payload LIKE '%isHourlyFresh%' ORDER BY rowid DESC LIMIT 150").all() as any[];
      const seenIds = new Set(hourlyItems.map(h => h.id || h.jobUrl));
      for (const r of rows) {
        if (!seenIds.has(r.id) && !seenIds.has(r.normalized_url)) {
          try {
            const p = JSON.parse(r.payload);
            hourlyItems.push({
              id: r.id,
              title: p.title || 'Software Engineer',
              company: p.company || 'Company',
              jobUrl: r.normalized_url,
              status: r.status,
              hourlySource: p.hourlySource || 'github_hunt',
              discoveredAt: p.discoveredAt || p.postedAt || new Date().toISOString(),
              durationMs: p.durationMs || 0,
              reason: p.error || p.reason || r.status,
            });
            seenIds.add(r.id);
          } catch {}
        }
      }
    } catch {} finally {
      try { db?.close(); } catch {}
    }
  }

  const history = readJobRunHistory(300);
  const historyMap = new Map<string, JobRunHistoryEntry>();
  for (const h of history) {
    if (h.jobId && !historyMap.has(h.jobId)) historyMap.set(h.jobId, h);
    if (h.url && !historyMap.has(h.url)) historyMap.set(h.url, h);
  }

  const enriched = hourlyItems.map(item => {
    const hist = historyMap.get(item.id) || historyMap.get(item.jobUrl);
    return {
      id: item.id,
      company: item.company || 'Unknown',
      title: item.title || 'Software Engineer',
      url: item.jobUrl || item.url || '',
      provider: item.provider || (item.jobUrl?.includes('greenhouse.io') ? 'greenhouse' : item.jobUrl?.includes('ashbyhq.com') ? 'ashby' : item.jobUrl?.includes('myworkdayjobs.com') ? 'workday' : 'ats'),
      hourlySource: item.hourlySource || 'github_hunt',
      discoveredAt: item.discoveredAt || item.postedAt || new Date().toISOString(),
      status: hist ? hist.status : (item.status || 'queued'),
      reason: hist ? hist.reason : (item.reason || '--'),
      durationMs: hist ? hist.durationMs : (item.durationMs || 0),
    };
  });

  const discovered1h = enriched.filter(j => new Date(j.discoveredAt).getTime() >= oneHourAgo).length;
  const discovered24h = enriched.filter(j => new Date(j.discoveredAt).getTime() >= oneDayAgo).length;
  const appliedHourlyCount = enriched.filter(j => j.status === 'applied').length;
  const queuedHourlyCount = enriched.filter(j => j.status === 'queued').length;
  const pausedHourlyCount = enriched.filter(j => j.status === 'paused_for_review').length;

  const bySource: Record<string, number> = {
    github_hunt: 0,
    linkedin_1h: 0,
    yc_hiring: 0,
    hn_hiring: 0,
  };
  for (const j of enriched) {
    const src = j.hourlySource || 'github_hunt';
    bySource[src] = (bySource[src] || 0) + 1;
  }

  const result = {
    now: new Date().toISOString(),
    lastSyncAt,
    discovered1h,
    discovered24h,
    appliedHourlyCount,
    queuedHourlyCount,
    pausedHourlyCount,
    bySource,
    jobs: enriched.slice(0, 150),
  };
  cachedHourlyJobsData = result;
  lastHourlyJobsMs = now;
  return result;
}

let cachedAppliedJobsData: any = null;
let lastAppliedJobsMs = 0;

export function getAppliedJobsData() {
  const now = Date.now();
  if (cachedAppliedJobsData && now - lastAppliedJobsMs < 1500) {
    return cachedAppliedJobsData;
  }

  const appliedJobs: any[] = [];
  const seenKeys = new Set<string>();

  if (fs.existsSync(SQLITE_DB_PATH)) {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(SQLITE_DB_PATH, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 15000;');
      const rows = db.prepare("SELECT id, normalized_url, payload FROM applications WHERE status = 'applied' ORDER BY rowid DESC").all() as any[];
      for (const r of rows) {
        try {
          const p = JSON.parse(r.payload);
          const key = r.id || r.normalized_url;
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);

          const rawUrl = p.jobUrl || p.url || r.normalized_url || '';
          const u = rawUrl.toLowerCase();
          const prov = p.canonicalKey ? p.canonicalKey.split(':')[0] :
            (u.includes('greenhouse.io') ? 'greenhouse' :
             u.includes('ashbyhq.com') ? 'ashby' :
             u.includes('lever.co') ? 'lever' :
             u.includes('myworkdayjobs.com') ? 'workday' :
             u.includes('smartrecruiters.com') ? 'smartrecruiters' : 'ats');

          const receipt = p.receipt || {};
          const receiptText = typeof receipt.text === 'string' ? receipt.text : '';
          const receiptObserved = receipt.existing !== true && !!receiptText.trim() && typeof receipt.url === 'string' && Number.isFinite(Date.parse(receipt.verifiedAt || ''));

          appliedJobs.push({
            id: r.id,
            company: p.company || '',
            title: p.title || '',
            url: rawUrl,
            provider: prov,
            location: p.location || '',
            appliedAt: p.appliedAt || receipt.verifiedAt || '',
            durationMs: p.durationMs || 0,
            durationSec: p.durationMs ? (p.durationMs / 1000).toFixed(1) + 's' : '--',
            receiptText,
            receiptObserved,
            receiptUrl: receipt.url || '',
            receiptPath: receipt.screenshotPath || receipt.receiptPath || '',
            screenshotPath: receipt.screenshotPath || '',
            fieldsFilled: p.fieldsFilled || 0,
            portalMethod: p.portalMethod || 'browser',
          });
        } catch {}
      }
    } catch (e: any) {
      if (!/database is locked/i.test(e?.message || '')) {
        console.error('[DASHBOARD] Error reading applied jobs from sqlite:', e);
      }
    } finally {
      try { db?.close(); } catch {}
    }
  }

  const history = readJobRunHistory(500);
  for (const h of history) {
    if (h.status === 'applied') {
      const key = h.jobId || h.url;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        appliedJobs.push({
          id: h.jobId || key,
          company: h.company || '',
          title: h.title || '',
          url: h.url,
          provider: h.provider || 'ats',
          location: '',
          appliedAt: h.finishedAt || '',
          durationMs: h.durationMs || 0,
          durationSec: h.durationMs ? (h.durationMs / 1000).toFixed(1) + 's' : '--',
          receiptText: h.receiptVerified ? 'Receipt recorded; evidence requires review' : '',
          receiptObserved: false,
          receiptUrl: '',
          receiptPath: '',
          screenshotPath: '',
          fieldsFilled: h.fieldsFilled || 0,
          portalMethod: h.lane || 'browser',
        });
      }
    }
  }

  appliedJobs.sort((a, b) => new Date(b.appliedAt).getTime() - new Date(a.appliedAt).getTime());

  const providerCounts: Record<string, number> = {
    ashby: 0,
    greenhouse: 0,
    workday: 0,
    lever: 0,
    smartrecruiters: 0,
    other: 0,
  };
  for (const j of appliedJobs) {
    const prov = (j.provider || 'other').toLowerCase();
    if (prov in providerCounts) {
      providerCounts[prov] = (providerCounts[prov] || 0) + 1;
    } else {
      providerCounts.other = (providerCounts.other || 0) + 1;
    }
  }

  const result = {
    total: appliedJobs.length,
    observedReceipts: appliedJobs.filter(job => job.receiptObserved).length,
    providerCounts,
    jobs: appliedJobs,
  };

  cachedAppliedJobsData = result;
  lastAppliedJobsMs = now;
  return result;
}

let cachedTelemetry: any = null;
let lastTelemetryMs = 0;

export function getDashboardTelemetry() {
  const now = Date.now();
  if (cachedTelemetry && now - lastTelemetryMs < 1500) {
    return cachedTelemetry;
  }
  const oneHourAgo = now - 3600_000;
  const oneDayAgo = now - 86400_000;

  const history: JobRunHistoryEntry[] = readJobRunHistory(200);

  let queueTotals: Record<string, number> = {
    applied: 0,
    failed: 0,
    paused_for_review: 0,
    queued: 0,
    skipped: 0,
  };

  if (fs.existsSync(QUEUE_SUMMARY_PATH)) {
    try {
      const qData = JSON.parse(fs.readFileSync(QUEUE_SUMMARY_PATH, 'utf8'));
      queueTotals = { ...queueTotals, ...qData };
    } catch {}
  }

  let queuedBreakdown = {
    greenhouse: 0,
    ashby: 0,
    lever: 0,
    smartrecruiters: 0,
    workday: 0,
    other: 0,
    total: 0,
  };

  if (fs.existsSync(SQLITE_DB_PATH)) {
    let db: DatabaseSync | null = null;
    try {
      const dbInstance = new DatabaseSync(SQLITE_DB_PATH, { readOnly: true });
      db = dbInstance;
      dbInstance.exec('PRAGMA busy_timeout = 15000;');
      const candRow = dbInstance.prepare("SELECT value FROM metadata WHERE key = 'candidate' LIMIT 1").get() as { value?: string } | undefined;
      const candidateFilter = candRow?.value;
      const statusRows = (candidateFilter
        ? dbInstance.prepare('SELECT status, count(1) as c FROM applications WHERE candidate_id = ? GROUP BY status').all(candidateFilter)
        : dbInstance.prepare('SELECT status, count(1) as c FROM applications GROUP BY status').all()) as Array<{ status: string; c: number }>;
      const statusCounts = new Map<string, number>();
      for (const row of statusRows) statusCounts.set(row.status, Number(row.c) || 0);

      const queuedUrls = (candidateFilter
        ? dbInstance.prepare("SELECT normalized_url FROM applications WHERE candidate_id = ? AND status = 'queued'").all(candidateFilter)
        : dbInstance.prepare("SELECT normalized_url FROM applications WHERE status = 'queued'").all()) as Array<{ normalized_url: string }>;
      let gh = 0;
      let as = 0;
      let lv = 0;
      let sr = 0;
      let wd = 0;
      for (const row of queuedUrls) {
        const u = (row.normalized_url || '').toLowerCase();
        if (u.includes('greenhouse.io')) gh++;
        else if (u.includes('ashbyhq.com')) as++;
        else if (u.includes('lever.co')) lv++;
        else if (u.includes('smartrecruiters.com')) sr++;
        else if (u.includes('myworkdayjobs.com')) wd++;
      }
      const totalQueuedInDb = statusCounts.get('queued') ?? queuedUrls.length;
      const totalAppliedInDb = statusCounts.get('applied') ?? 0;

      const total = totalQueuedInDb > 0 ? totalQueuedInDb : (gh + as + lv + sr + wd);
      const other = Math.max(0, total - (gh + as + lv + sr + wd));

      queuedBreakdown = {
        greenhouse: gh,
        ashby: as,
        lever: lv,
        smartrecruiters: sr,
        workday: wd,
        other,
        total,
      };

      queueTotals.queued = total;
      queueTotals.applied = totalAppliedInDb;
    } catch {} finally {
      try { db?.close(); } catch {}
    }
  }

  history.sort((a, b) => new Date(b.finishedAt).getTime() - new Date(a.finishedAt).getTime());

  const past1h = history.filter(h => new Date(h.finishedAt).getTime() >= oneHourAgo);
  const past24h = history.filter(h => new Date(h.finishedAt).getTime() >= oneDayAgo);

  const summarizeWindow = (items: typeof history) => {
    const withDur = items.filter(i => i.durationMs > 0);
    const sortedDur = withDur.map(i => i.durationMs).sort((a, b) => a - b);
    const avgMs = withDur.length ? Math.round(withDur.reduce((s, i) => s + i.durationMs, 0) / withDur.length) : 0;
    const p50Ms = sortedDur.length ? sortedDur[Math.floor(sortedDur.length * 0.5)]! : 0;
    const p95Ms = sortedDur.length ? sortedDur[Math.floor(sortedDur.length * 0.95)]! : 0;

    return {
      totalProcessed: items.length,
      applied: items.filter(i => i.status === 'applied').length,
      failed: items.filter(i => i.status === 'failed').length,
      paused: items.filter(i => i.status === 'paused_for_review').length,
      skipped: items.filter(i => i.status === 'skipped').length,
      avgDurationSec: (avgMs / 1000).toFixed(1),
      p50DurationSec: (p50Ms / 1000).toFixed(1),
      p95DurationSec: (p95Ms / 1000).toFixed(1),
    };
  };

  const targetProviders = ['greenhouse', 'ashby', 'lever', 'workday', 'smartrecruiters'];
  const providerStats: Record<string, {
    runs: number;
    applied: number;
    failed: number;
    avgSec: string;
    fastestSec: string;
    slowestSec: string;
    p95Sec: string;
  }> = {};

  for (const prov of targetProviders) {
    providerStats[prov] = {
      runs: 0,
      applied: 0,
      failed: 0,
      avgSec: '0.0',
      fastestSec: '0.0',
      slowestSec: '0.0',
      p95Sec: '0.0',
    };
  }

  for (const h of history) {
    const prov = (h.provider || 'other').toLowerCase();
    if (!providerStats[prov]) {
      providerStats[prov] = {
        runs: 0,
        applied: 0,
        failed: 0,
        avgSec: '0.0',
        fastestSec: '0.0',
        slowestSec: '0.0',
        p95Sec: '0.0',
      };
    }
    providerStats[prov]!.runs += 1;
    if (h.status === 'applied') providerStats[prov]!.applied += 1;
    if (h.status === 'failed') providerStats[prov]!.failed += 1;
  }

  for (const prov of Object.keys(providerStats)) {
    const durs = history
      .filter(h => (h.provider || 'other').toLowerCase() === prov && h.durationMs > 0)
      .map(x => x.durationMs)
      .sort((a, b) => a - b);
    if (durs.length > 0) {
      const avg = durs.reduce((s, x) => s + x, 0) / durs.length / 1000;
      const fastest = durs[0]! / 1000;
      const slowest = durs[durs.length - 1]! / 1000;
      const p95 = durs[Math.floor(durs.length * 0.95)]! / 1000;
      providerStats[prov]!.avgSec = avg.toFixed(1);
      providerStats[prov]!.fastestSec = fastest.toFixed(1);
      providerStats[prov]!.slowestSec = slowest.toFixed(1);
      providerStats[prov]!.p95Sec = p95.toFixed(1);
    }
  }

  let logLines: string[] = [];
  if (fs.existsSync(LOG_PATH)) {
    try {
      const stat = fs.statSync(LOG_PATH);
      if (stat.size > 0) {
        const bytesToRead = Math.min(stat.size, 64 * 1024);
        const buf = Buffer.alloc(bytesToRead);
        const fd = fs.openSync(LOG_PATH, 'r');
        try { fs.readSync(fd, buf, 0, bytesToRead, stat.size - bytesToRead); }
        finally { fs.closeSync(fd); }
        logLines = buf.toString('utf8').split(/\r?\n/).slice(-250);
      }
    } catch {}
  }

  let scoreboard = {};
  if (fs.existsSync(SCOREBOARD_PATH)) {
    try {
      scoreboard = JSON.parse(fs.readFileSync(SCOREBOARD_PATH, 'utf8'));
    } catch {}
  }

  let workerPid: number | null = null;
  if (fs.existsSync(LOCK_PATH)) {
    try {
      const raw = fs.readFileSync(LOCK_PATH, 'utf8').trim();
      const lockData = JSON.parse(raw);
      const pidVal = typeof lockData === 'number' ? lockData : (lockData.pid || null);
      if (pidVal) {
        try {
          process.kill(pidVal, 0);
          workerPid = pidVal;
        } catch {
          workerPid = null;
        }
      }
    } catch {
      try {
        const raw = fs.readFileSync(LOCK_PATH, 'utf8').trim();
        const num = parseInt(raw, 10);
        if (!isNaN(num) && num > 0) {
          process.kill(num, 0);
          workerPid = num;
        }
      } catch {}
    }
  }

  let outreachLeadsCount = 0;
  if (fs.existsSync(OUTREACH_PATH)) {
    try {
      const leads = JSON.parse(fs.readFileSync(OUTREACH_PATH, 'utf8'));
      if (Array.isArray(leads)) outreachLeadsCount = leads.length;
    } catch {}
  }

  let inFlightJob: any = null;
  if (fs.existsSync(IN_FLIGHT_PATH)) {
    try {
      const raw = fs.readFileSync(IN_FLIGHT_PATH, 'utf8').trim();
      if (raw && raw !== '{}') {
        const data = JSON.parse(raw);
        const keys = Object.keys(data);
        const firstKey = keys[0];
        if (firstKey) inFlightJob = data[firstKey];
      }
    } catch {}
  }

  const activeLanes = ['greenhouse', 'ashby', 'workday', 'smartrecruiters', 'lever'];
  const observedReceipts = getAppliedJobsData().observedReceipts;

  const telemetry = {
    now: new Date().toISOString(),
    workerPid,
    inFlightJob,
    activeLanes,
    observedReceipts,
    verifiedReceipts: observedReceipts,
    outreachLeads: outreachLeadsCount,
    queueTotals,
    queuedBreakdown,
    window1h: summarizeWindow(past1h),
    window24h: summarizeWindow(past24h),
    windowAll: summarizeWindow(history),
    providerStats,
    recentRuns: history.slice(0, 150),
    scoreboard,
    logLines,
    doctorStatus: getDoctorStatus(),
    sentinelStopped: fs.existsSync(path.resolve('STOP_AUTOAPPLY.flag')) || fs.existsSync(path.resolve('state/autoapply/portal-review/STOP_AUTOAPPLY.flag')),
  };
  cachedTelemetry = telemetry;
  lastTelemetryMs = now;
  return telemetry;
}

function renderDashboardHtml(initialTelemetry?: any, initialErrors?: any, initialHourly?: any, initialApplied?: any): string {
  const initBootstrap = `<script>\n  window.__INITIAL_TELEMETRY__ = ${JSON.stringify(initialTelemetry || null).replace(/</g, '\\u003c')};\n  window.__INITIAL_OVERNIGHT_ERRORS__ = ${JSON.stringify(initialErrors || null).replace(/</g, '\\u003c')};\n  window.__INITIAL_HOURLY__ = ${JSON.stringify(initialHourly || null).replace(/</g, '\\u003c')};\n  window.__INITIAL_APPLIED__ = ${JSON.stringify(initialApplied || null).replace(/</g, '\\u003c')};\n</script>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>\n${initBootstrap}
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Auto-Apply Executive Command Center & Live Operations</title>
<style>
  :root {
    --bg-main: #0b0f17;
    --bg-card: #131924;
    --bg-card-alt: #1a2232;
    --border: #243044;
    --text-primary: #f1f5f9;
    --text-muted: #94a3b8;
    --accent: #38bdf8;
    --success: #34d399;
    --warning: #fbbf24;
    --danger: #f87171;
    --font: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    --mono: "SF Mono", Consolas, "Liberation Mono", Menlo, Courier, monospace;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    background: var(--bg-main);
    color: var(--text-primary);
    font-family: var(--font);
    font-size: 13.5px;
    line-height: 1.5;
    padding: 20px;
  }
  .container { max-width: 1540px; margin: 0 auto; }
  header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding-bottom: 16px;
    margin-bottom: 16px;
    border-bottom: 1px solid var(--border);
    flex-wrap: wrap;
    gap: 12px;
  }
  .header-title { display: flex; align-items: center; gap: 12px; }
  .header-title h1 { font-size: 20px; font-weight: 700; letter-spacing: -0.3px; }
  .pulse-dot {
    width: 10px; height: 10px; border-radius: 50%; background: var(--success);
    box-shadow: 0 0 10px var(--success);
    animation: pulse 2s infinite;
  }
  @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.4; } }
  .header-actions { display: flex; align-items: center; gap: 8px; }
  .action-btn {
    background: var(--bg-card-alt);
    border: 1px solid var(--border);
    color: var(--text-primary);
    padding: 6px 12px;
    border-radius: 6px;
    cursor: pointer;
    font-size: 12px;
    font-weight: 600;
    transition: all 0.15s ease;
  }
  .action-btn:hover {
    background: var(--accent);
    color: #0b0f17;
    border-color: var(--accent);
  }
  .header-meta { display: flex; align-items: center; gap: 16px; font-size: 12px; color: var(--text-muted); }
  .badge {
    display: inline-block; padding: 2px 8px; border-radius: 4px;
    font-size: 11px; font-weight: 600; text-transform: uppercase;
  }
  .badge-success { background: rgba(52, 211, 153, 0.15); color: var(--success); border: 1px solid var(--success); }
  .badge-warning { background: rgba(251, 191, 36, 0.15); color: var(--warning); border: 1px solid var(--warning); }
  .badge-danger { background: rgba(248, 113, 113, 0.15); color: var(--danger); border: 1px solid var(--danger); }
  .badge-muted { background: rgba(148, 163, 184, 0.15); color: var(--text-muted); border: 1px solid var(--border); }
  .badge-accent { background: rgba(56, 189, 248, 0.15); color: var(--accent); border: 1px solid var(--accent); }

  /* Navigation Tabs */
  .nav-tabs { display: flex; gap: 8px; margin-bottom: 20px; border-bottom: 1px solid var(--border); padding-bottom: 10px; flex-wrap: wrap; }
  .nav-tab {
    background: var(--bg-card);
    border: 1px solid var(--border);
    color: var(--text-muted);
    padding: 9px 18px;
    border-radius: 6px;
    cursor: pointer;
    font-size: 13px;
    font-weight: 600;
    transition: all 0.15s ease;
  }
  .nav-tab:hover { color: var(--text-primary); border-color: var(--accent); }
  .nav-tab.active { background: var(--accent); color: #0b0f17; font-weight: 700; border-color: var(--accent); box-shadow: 0 0 12px rgba(56, 189, 248, 0.4); }
  .tab-pane { display: none; }
  .tab-pane.active { display: block; }

  /* KPI Cards */
  .grid-strip { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 14px; margin-bottom: 20px; }
  .card {
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 16px;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.25);
  }
  .card-title {
    font-size: 11.5px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.5px;
    color: var(--text-muted);
    margin-bottom: 10px;
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  .kpi-row { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 4px; }
  .kpi-main { font-size: 26px; font-weight: 700; color: #fff; }
  .kpi-sub { font-size: 12px; color: var(--text-muted); }
  .kpi-pill-group { display: flex; gap: 8px; margin-top: 10px; flex-wrap: wrap; }
  .kpi-pill { font-size: 11.5px; padding: 2px 7px; background: var(--bg-card-alt); border-radius: 4px; }

  /* Panels Layout */
  .two-col { display: grid; grid-template-columns: 2fr 1fr; gap: 16px; margin-bottom: 20px; }
  @media (max-width: 1024px) { .two-col { grid-template-columns: 1fr; } }

  /* Table styling */
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  th, td { padding: 9px 12px; text-align: left; border-bottom: 1px solid var(--border); }
  th { background: var(--bg-card-alt); font-weight: 600; color: var(--text-muted); font-size: 11.5px; text-transform: uppercase; }
  tr:hover td { background: rgba(255, 255, 255, 0.02); }
  .mono { font-family: var(--mono); font-size: 11.5px; }
  .table-wrap { overflow-x: auto; max-height: 520px; }

  /* Controls & Filters */
  .filter-bar { display: flex; gap: 8px; align-items: center; margin-bottom: 12px; flex-wrap: wrap; }
  .filter-btn {
    background: var(--bg-card-alt);
    border: 1px solid var(--border);
    color: var(--text-primary);
    padding: 5px 12px;
    border-radius: 5px;
    cursor: pointer;
    font-size: 12px;
    font-weight: 500;
  }
  .filter-btn.active {
    background: var(--accent);
    color: #0b0f17;
    font-weight: 700;
    border-color: var(--accent);
  }
  .search-input {
    background: var(--bg-card-alt);
    border: 1px solid var(--border);
    color: var(--text-primary);
    padding: 5px 12px;
    border-radius: 5px;
    font-size: 12px;
    outline: none;
    flex-grow: 1;
    min-width: 220px;
  }
  .search-input:focus { border-color: var(--accent); }

  /* Live logs console */
  .log-console {
    background: #06090e;
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 12px;
    font-family: var(--mono);
    font-size: 11.5px;
    height: 340px;
    overflow-y: auto;
    white-space: pre-wrap;
    word-break: break-all;
    line-height: 1.5;
  }
  .log-line-error { color: var(--danger); font-weight: 600; }
  .log-line-applied { color: var(--success); font-weight: 700; }
  .log-line-warn { color: var(--warning); }
  .log-line-info { color: var(--accent); }
</style>
</head>
<body>
<div class="container">
  <!-- GEN-455: Glowing Green Urgent Interviews & OAs Radar Banner -->
  <div id="inbox-interview-banner" style="display: none; margin-bottom: 16px; background: rgba(16, 185, 129, 0.15); border: 1px solid #10b981; border-radius: 8px; padding: 14px 20px; box-shadow: 0 0 15px rgba(16, 185, 129, 0.3);">
    <div style="display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px;">
      <div style="display: flex; align-items: center; gap: 12px;">
        <span style="font-size: 24px;">🎯</span>
        <div>
          <div style="font-weight: 700; font-size: 15px; color: #34d399;" id="inbox-banner-title">INTERVIEWS & ONLINE ASSESSMENTS RADAR</div>
          <div style="font-size: 12.5px; color: var(--text-primary); margin-top: 2px;" id="inbox-banner-subtitle">Recruiter replies or technical assessments detected in your inbox!</div>
        </div>
      </div>
      <div id="inbox-banner-pills" style="display: flex; gap: 8px; flex-wrap: wrap;"></div>
    </div>
  </div>

  <header>
    <div class="header-title">
      <div class="pulse-dot"></div>
      <h1>Auto-Apply Operations & Executive Command Center</h1>
      <span id="worker-badge" class="badge badge-muted">Checking PID...</span>
    </div>
    <div class="header-actions">
      <button id="btn-header-sync" class="action-btn" title="Sync Hourly Discoveries">⚡ Sync Hourly</button>
      <button id="btn-header-requeue" class="action-btn" title="Recover Failed/Paused Jobs">♻️ Requeue Recoverable</button>
      <button id="btn-header-reset-diag" class="action-btn" title="Reset Diagnostics Log">🧹 Reset Diagnostics</button>
      <button id="btn-header-stop-daemon" class="action-btn" style="border-color: #ef4444; color: #ef4444;" title="Explicit Stop Sticky Daemon (Sets STOP_AUTOAPPLY.flag)">🛑 Explicit Stop Daemon</button>
      <button id="btn-header-resume-daemon" class="action-btn" style="border-color: #10b981; color: #10b981;" title="Resume Sticky Supervisor & Runner">▶️ Resume Sticky Daemon</button>
    </div>
    <div class="header-meta">
      <span>Auto-refresh: <strong class="mono">3s</strong></span>
      <span>Last sync: <span id="last-sync" class="mono">--</span></span>
    </div>
  </header>

  <!-- TOP KPI STRIP -->
  <div class="grid-strip">
    <!-- VERIFIED RECEIPTS -->
    <div class="card">
      <div class="card-title">
        <span>🏆 Recorded Applications</span>
        <span class="badge badge-success">Disk Proof</span>
      </div>
      <div class="kpi-row">
        <div id="kpi-top-applied" class="kpi-main" style="color: var(--success);">—</div>
        <div class="kpi-sub">Applications Confirmed</div>
      </div>
      <div class="kpi-pill-group">
        <span class="kpi-pill">Ashby: <strong id="kpi-top-ashby">17</strong></span>
        <span class="kpi-pill">GH: <strong id="kpi-top-gh">17</strong></span>
        <span class="kpi-pill">WD: <strong id="kpi-top-wd">11</strong></span>
        <span class="kpi-pill">Other: <strong id="kpi-top-other">3</strong></span>
      </div>
    </div>

    <!-- QUEUED BY ATS PROVIDER -->
    <div class="card">
      <div class="card-title">
        <span>Queued by ATS Provider</span>
        <span class="badge badge-accent">Multi-Lane</span>
      </div>
      <div class="kpi-row">
        <div id="kpi-total-queued" class="kpi-main mono" style="color: var(--accent);">7,960</div>
        <div class="kpi-sub">Pending Backfill</div>
      </div>
      <div id="queued-breakdown-pills" class="kpi-pill-group">
        <span class="kpi-pill">GH: <strong id="kpi-q-gh" style="color: #fff">157</strong></span>
        <span class="kpi-pill">Ashby: <strong id="kpi-q-as" style="color: #fff">92</strong></span>
        <span class="kpi-pill">Lever: <strong id="kpi-q-lv" style="color: #fff">62</strong></span>
        <span class="kpi-pill">SR: <strong id="kpi-q-sr" style="color: #fff">1,542</strong></span>
        <span class="kpi-pill">WD: <strong id="kpi-q-wd" style="color: #fff">6,107</strong></span>
      </div>
    </div>

    <!-- 1H ROLLING THROUGHPUT -->
    <div class="card">
      <div class="card-title">
        <span>Past 1 Hour Throughput</span>
        <span class="badge badge-accent">Live 60m</span>
      </div>
      <div class="kpi-row">
        <div class="kpi-main" id="kpi-top-1h-applied">0</div>
        <div class="kpi-sub">Applied / <span id="kpi-top-1h-total">0</span> Runs</div>
      </div>
      <div class="kpi-pill-group">
        <span class="kpi-pill">Failed: <strong id="kpi-top-1h-failed" style="color: var(--danger)">0</strong></span>
        <span class="kpi-pill">Paused: <strong id="kpi-top-1h-paused" style="color: var(--warning)">0</strong></span>
        <span class="kpi-pill">Avg: <strong id="kpi-top-1h-avg" class="mono">0.0s</strong></span>
      </div>
    </div>

    <!-- SYSTEM SPEED & BENCHMARK -->
    <div class="card">
      <div class="card-title">
        <span>Speed & System State</span>
        <span class="badge badge-muted">Worker</span>
      </div>
      <div class="kpi-row">
        <div class="kpi-main mono" id="kpi-top-bench-avg">0.0s</div>
        <div class="kpi-sub">Avg Run Duration</div>
      </div>
      <div class="kpi-pill-group">
        <span class="kpi-pill">Worker PID: <strong id="kpi-worker-pid" class="mono">--</strong></span>
        <span class="kpi-pill">Leads: <strong id="kpi-outreach-leads" style="color: var(--accent)">0</strong></span>
      </div>
    </div>
  </div>

  <!-- NAVIGATION TABS -->
  <div class="nav-tabs">
    <button class="nav-tab active" data-tab="tab-applied">🏆 Recorded Applications (<span id="tab-applied-count">—</span>)</button>
    <button class="nav-tab" data-tab="tab-hourly">⚡ Hourly Fresh Jobs (Priority #1)</button>
    <button class="nav-tab" data-tab="tab-overview">📊 All Jobs & Backfill Overview</button>
    <button class="nav-tab" data-tab="tab-diagnostics">🛠️ Live Diagnostics & Unmapped Questions</button>
    <button class="nav-tab" data-tab="tab-outreach" id="outreach-tab-btn">✉️ Outreach Center (<span id="outreach-tab-count">0</span> Ready)</button>
    <button class="nav-tab" data-tab="tab-audit" id="audit-tab-btn">&#9201; Audit Window &amp; Diff</button>
    <button class="nav-tab" data-tab="tab-field-gaps" id="field-gaps-tab-btn">&#129513; Field Gaps &amp; Scout</button>
    <button class="nav-tab" data-tab="tab-ops" id="ops-tab-btn">&#129504; AI Router, Resumes &amp; Ops</button>
  </div>

  <!-- TAB 1: VERIFIED APPLIED JOBS (DEFAULT ACTIVE) -->
  <div id="tab-applied" class="tab-pane active">
    <div class="card" style="margin-bottom: 16px; background: rgba(52, 211, 153, 0.08); border-color: rgba(52, 211, 153, 0.3);">
      <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px;">
        <div style="display: flex; align-items: center; gap: 10px;">
          <span style="font-size: 20px;">🏆</span>
          <div>
            <strong style="color: var(--success); font-size: 15px;">Recorded Applications:</strong>
            <span style="color: var(--text-muted); margin-left: 6px;">Recorded application states and observed receipt fields require independent review.</span>
          </div>
        </div>
        <div class="badge badge-success" style="font-size: 13px; padding: 4px 10px;">
          <span id="applied-verified-pill">—</span> Receipts Observed
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-title">
        <span>🏆 Recorded Applications Feed</span>
        <span id="applied-table-count" class="mono">— jobs</span>
      </div>
      <div class="filter-bar">
        <button class="filter-btn active" data-applied-filter="all">All Providers</button>
        <button class="filter-btn" data-applied-filter="greenhouse">Greenhouse</button>
        <button class="filter-btn" data-applied-filter="ashby">Ashby</button>
        <button class="filter-btn" data-applied-filter="workday">Workday</button>
        <button class="filter-btn" data-applied-filter="other">Other ATS</button>
        <input type="text" id="applied-search" class="search-input" placeholder="Search company / role / provider / receipt...">
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Applied At</th>
              <th>Company</th>
              <th>Role</th>
              <th>Provider</th>
              <th>Duration</th>
              <th>Receipt / Proof Evidence</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody id="applied-tbody">
            <tr><td colspan="7" style="text-align: center; color: var(--text-muted)">Loading recorded applications...</td></tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>

  <!-- TAB 2: HOURLY FRESH JOBS (PRIORITY #1) -->
  <div id="tab-hourly" class="tab-pane">
    <div class="card" style="margin-bottom: 16px; background: rgba(56, 189, 248, 0.08); border-color: rgba(56, 189, 248, 0.3);">
      <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px;">
        <div style="display: flex; align-items: center; gap: 10px;">
          <span style="font-size: 18px;">⚡</span>
          <div>
            <strong>Priority #1 Preemption Active:</strong>
            <span style="color: var(--text-muted); margin-left: 6px;">Fresh hourly discoveries receive a +10,000 priority bonus and jump directly to the head of the 7,900+ backfill queue.</span>
          </div>
        </div>
        <div style="display: flex; align-items: center; gap: 10px;">
          <span class="kpi-pill mono">Discovery Sync: <strong id="hourly-sync-time">--</strong></span>
          <button id="btn-trigger-sync" class="filter-btn" style="background: var(--accent); color: #0b0f17; font-weight: 700;">🔄 Sync Hourly Now</button>
        </div>
      </div>
    </div>

    <!-- Hourly KPI Grid -->
    <div class="grid-strip">
      <div class="card">
        <div class="card-title">
          <span>Past 1 Hour Fresh</span>
          <span class="badge badge-accent">1H Discovery</span>
        </div>
        <div class="kpi-row">
          <div id="kpi-hourly-1h" class="kpi-main">0</div>
          <div class="kpi-sub">Jobs Discovered &lt; 60m</div>
        </div>
      </div>

      <div class="card">
        <div class="card-title">
          <span>Past 24 Hours Fresh</span>
          <span class="badge badge-accent">24H Rolling</span>
        </div>
        <div class="kpi-row">
          <div id="kpi-hourly-24h" class="kpi-main">0</div>
          <div class="kpi-sub">Total Discovered Today</div>
        </div>
      </div>

      <div class="card">
        <div class="card-title">
          <span>Hourly Applied</span>
          <span class="badge badge-success">Completed</span>
        </div>
        <div class="kpi-row">
          <div id="kpi-hourly-applied" class="kpi-main" style="color: var(--success)">0</div>
          <div class="kpi-sub">Fresh Applications Sent</div>
        </div>
      </div>

      <div class="card">
        <div class="card-title">
          <span>Hourly Queued Front</span>
          <span class="badge badge-warning">Head of Queue</span>
        </div>
        <div class="kpi-row">
          <div id="kpi-hourly-queued" class="kpi-main" style="color: var(--accent)">0</div>
          <div class="kpi-sub">Pending Next Run</div>
        </div>
      </div>
    </div>

    <!-- Hourly Sources Breakdown Pill Group -->
    <div class="card" style="margin-bottom: 20px;">
      <div class="card-title">Discovery Sources Breakdown</div>
      <div id="hourly-sources-pills" class="kpi-pill-group">
        <span class="kpi-pill">Loading source channels...</span>
      </div>
    </div>

    <!-- Hourly Jobs Table -->
    <div class="card">
      <div class="card-title">
        <span>⚡ Fresh Hourly Jobs Feed (Priority #1)</span>
        <span id="hourly-table-count" class="mono">0 jobs</span>
      </div>
      <div class="filter-bar">
        <button class="filter-btn active" data-hourly-filter="all">All Fresh</button>
        <button class="filter-btn" data-hourly-filter="applied">Applied</button>
        <button class="filter-btn" data-hourly-filter="queued">Queued</button>
        <button class="filter-btn" data-hourly-filter="paused">Paused</button>
        <input type="text" id="hourly-search" class="search-input" placeholder="Search company / role / source...">
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Discovered</th>
              <th>Company</th>
              <th>Role</th>
              <th>Provider</th>
              <th>Hourly Source</th>
              <th>Duration</th>
              <th>Status</th>
              <th>Reason / Outcome</th>
            </tr>
          </thead>
          <tbody id="hourly-tbody">
            <tr><td colspan="8" style="text-align: center; color: var(--text-muted)">Loading fresh hourly jobs...</td></tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>

  <!-- TAB 3: ALL JOBS & BACKFILL OVERVIEW -->
  <div id="tab-overview" class="tab-pane">
    <div class="two-col">
      <!-- LEFT: RUNS TABLE -->
      <div class="card">
        <div class="card-title">
          <span>Job Runs & Live Activity Feed</span>
          <span id="runs-count" class="mono">0 runs</span>
        </div>
        <div class="filter-bar">
          <button class="filter-btn active" data-filter="all">All</button>
          <button class="filter-btn" data-filter="applied">Applied</button>
          <button class="filter-btn" data-filter="paused">Paused</button>
          <button class="filter-btn" data-filter="failed">Failed</button>
          <button class="filter-btn" data-filter="skipped">Skipped</button>
          <input type="text" id="run-search" class="search-input" placeholder="Search company / role / provider / reason...">
        </div>
        <div class="table-wrap" id="runs-table-wrap">
          <table>
            <thead>
              <tr>
                <th>Finished</th>
                <th>Company</th>
                <th>Role</th>
                <th>Provider</th>
                <th>Lane</th>
                <th>Duration</th>
                <th>Fields</th>
                <th>Status</th>
                <th>Reason / Proof</th>
              </tr>
            </thead>
            <tbody id="runs-tbody">
              <tr><td colspan="9" style="text-align: center; color: var(--text-muted)">Loading telemetry...</td></tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- RIGHT: ATS BENCHMARKS & IN-FLIGHT -->
      <div style="display: flex; flex-direction: column; gap: 16px;">
        <div class="card">
          <div class="card-title">Per-ATS Speed & Duration Benchmarks</div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>ATS Provider</th>
                  <th>Runs</th>
                  <th>Applied</th>
                  <th>Avg</th>
                  <th>Min</th>
                  <th>Max</th>
                  <th>P95</th>
                </tr>
              </thead>
              <tbody id="provider-tbody">
                <tr><td colspan="7" style="text-align: center; color: var(--text-muted)">Loading providers...</td></tr>
              </tbody>
            </table>
          </div>
        </div>

        <div class="card">
          <div class="card-title">In-Flight Application State</div>
          <div id="inflight-box" style="font-size: 12.5px; color: var(--text-muted);">
            Idle (Waiting for chunk execution)
          </div>
        </div>
      </div>
    </div>

    <!-- LIVE DAEMON LOG CONSOLE -->
    <div class="card">
      <div class="card-title">
        <span>Live Daemon Console (out/hourly-daemon.log)</span>
        <div style="display: flex; gap: 8px; align-items: center;">
          <label style="font-size: 11px; text-transform: none; display: flex; align-items: center; gap: 4px; cursor: pointer;">
            <input type="checkbox" id="log-autoscroll" checked> Auto-scroll
          </label>
        </div>
      </div>
      <div class="filter-bar">
        <button class="filter-btn active" data-log-filter="all">All Logs</button>
        <button class="filter-btn" data-log-filter="applied">Applied Only</button>
        <button class="filter-btn" data-log-filter="error">Errors & Failed</button>
        <button class="filter-btn" data-log-filter="hitl">HITL Popups</button>
        <input type="text" id="log-search" class="search-input" placeholder="Filter log text...">
      </div>
      <div id="log-console" class="log-console">Streaming log lines...</div>
    </div>
  </div>

  <!-- TAB 4: LIVE DIAGNOSTICS & UNMAPPED QUESTIONS -->
  <div id="tab-diagnostics" class="tab-pane">    <div class="card" style="margin-bottom: 20px;">
      <div class="card-title">
        <span>Overnight Errors & To-Improve Diagnostics (GEN-47)</span>
        <span id="overnight-errors-sync" class="mono" style="font-size: 11px;">Syncing...</span>
      </div>

      <div style="margin-bottom: 16px;">
        <div style="font-size: 11.5px; font-weight: 700; text-transform: uppercase; color: var(--text-muted); margin-bottom: 8px;">
          Live Error Counts by Category
        </div>
        <div id="overnight-categories-pills" class="kpi-pill-group">
          <span class="kpi-pill">Loading overnight error categories...</span>
        </div>
      </div>

      <div class="two-col" style="margin-bottom: 0;">
        <div>
          <div style="font-size: 11.5px; font-weight: 700; text-transform: uppercase; color: var(--text-muted); margin-bottom: 8px;">
            Top Unmapped Form Questions (Occurrences & Widgets)
          </div>
          <div class="table-wrap" style="max-height: 360px;">
            <table>
              <thead>
                <tr>
                  <th>#</th>
                  <th>Question Text</th>
                  <th>Widget</th>
                  <th>Count</th>
                  <th>Sample Options</th>
                </tr>
              </thead>
              <tbody id="unmapped-questions-tbody">
                <tr><td colspan="5" style="text-align: center; color: var(--text-muted)">No unmapped questions logged.</td></tr>
              </tbody>
            </table>
          </div>
        </div>

        <div>
          <div style="font-size: 11.5px; font-weight: 700; text-transform: uppercase; color: var(--text-muted); margin-bottom: 8px;">
            Validation Errors & Missed Button Selectors
          </div>
          <div class="table-wrap" style="max-height: 360px;">
            <table>
              <thead>
                <tr>
                  <th>Company</th>
                  <th>Step / Heading</th>
                  <th>Banner / Error</th>
                  <th>Missed Buttons Detected</th>
                </tr>
              </thead>
              <tbody id="missed-buttons-tbody">
                <tr><td colspan="4" style="text-align: center; color: var(--text-muted)">No missed button selectors logged.</td></tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-title">Pareto Scoreboard Issues</div>
      <div id="scoreboard-content" style="font-size: 12px; color: var(--text-muted)">
        Loading scoreboard...
      </div>
    </div>
  </div>

  <!-- TAB 5: OUTREACH CENTER (GEN-442) -->
  <div id="tab-outreach" class="tab-pane">
    <div class="card" style="margin-bottom:20px;">
      <div class="card-title">
        <span>✉️ Outreach Center — Applied Job Cold Follow-Up Emails</span>
        <span id="outreach-sync-label" class="mono" style="font-size:11px;">Loading...</span>
      </div>
      <div style="margin-bottom:12px;font-size:12px;color:var(--text-muted);">
        Showing all applied jobs with discovered recipient emails, MX provider, subject line, and 1-click copy action.
      </div>
      <div style="margin-bottom:14px; display:flex; gap:10px; align-items:center;">
        <button id="btn-outreach-dryrun" class="btn btn-sm btn-outline" onclick="triggerOutreachBatch(true)" style="padding:6px 14px; font-weight:600; cursor:pointer;">
          📤 Dry-Run Next 5 Outreach Emails
        </button>
        <button id="btn-outreach-send" class="btn btn-sm" onclick="triggerOutreachBatch(false)" style="padding:6px 14px; font-weight:600; background:var(--accent); color:#fff; cursor:pointer;">
          🚀 Send Next 5 Outreach Emails (Live SMTP)
        </button>
        <span id="outreach-action-status" style="font-size:12px; color:var(--text-muted);"></span>
      </div>
      <div id="outreach-table-container">
        <table style="width:100%;border-collapse:collapse;font-size:12px;">
          <thead>
            <tr style="color:var(--text-muted);text-align:left;border-bottom:1px solid var(--border);">
              <th style="padding:6px 8px;">Company</th>
              <th style="padding:6px 8px;">Role</th>
              <th style="padding:6px 8px;">Recipient(s)</th>
              <th style="padding:6px 8px;">MX Provider</th>
              <th style="padding:6px 8px;">Subject</th>
              <th style="padding:6px 8px;">Actions</th>
            </tr>
          </thead>
          <tbody id="outreach-tbody">
            <tr><td colspan="6" style="padding:16px;text-align:center;color:var(--text-muted);">Loading outreach leads...</td></tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>

  <!-- TAB 6: AUDIT WINDOW & ERROR DIFF -->
  <div id="tab-audit" class="tab-pane">
    <div class="card" style="margin-bottom: 16px;">
      <div class="card-title">
        <span>&#9201; Rolling Time-Window Audit (Current vs Prior Window)</span>
        <span id="audit-summary-pill" class="badge badge-accent">Loading...</span>
      </div>
      <div class="filter-bar">
        <button class="filter-btn audit-hrs-btn" data-hours="1">Last 1h</button>
        <button class="filter-btn active audit-hrs-btn" data-hours="4">Last 4h</button>
        <button class="filter-btn audit-hrs-btn" data-hours="12">Last 12h</button>
        <button class="filter-btn audit-hrs-btn" data-hours="24">Last 24h</button>
        <button class="filter-btn audit-hrs-btn" data-hours="48">Last 48h</button>
        <button class="action-btn" onclick="loadAuditWindow()">&#8635; Refresh Audit</button>
      </div>
      <div class="grid-strip" style="margin-bottom: 0;">
        <div class="card"><div class="card-title"><span>Current Window</span></div><div class="kpi-row"><div id="aw-cur-applied" class="kpi-main" style="color:var(--success);">0</div><div class="kpi-sub">Applied / <span id="aw-cur-total">0</span> Runs (<span id="aw-cur-rate">0%</span>)</div></div></div>
        <div class="card"><div class="card-title"><span>Prior Window</span></div><div class="kpi-row"><div id="aw-prev-applied" class="kpi-main">0</div><div class="kpi-sub">Applied / <span id="aw-prev-total">0</span> Runs</div></div></div>
        <div class="card"><div class="card-title"><span>New vs Resolved Errors</span></div><div class="kpi-row"><div class="kpi-main"><span id="aw-new-count" style="color:var(--danger);">0</span> / <span id="aw-res-count" style="color:var(--success);">0</span></div><div class="kpi-sub">New / Resolved</div></div></div>
      </div>
    </div>
    <div class="grid-strip">
      <div class="card"><div class="card-title"><span>&#127381; New Errors</span></div><div id="aw-new-list" class="table-wrap" style="max-height:260px;font-size:12px;">Loading...</div></div>
      <div class="card"><div class="card-title"><span>&#9888; Persistent Errors</span></div><div id="aw-pers-list" class="table-wrap" style="max-height:260px;font-size:12px;">Loading...</div></div>
      <div class="card"><div class="card-title"><span>&#9989; Resolved Errors</span></div><div id="aw-res-list" class="table-wrap" style="max-height:260px;font-size:12px;">Loading...</div></div>
    </div>
    <div class="two-col">
      <div class="card"><div class="card-title"><span>ATS Duration &amp; Timeout Health</span></div><div class="table-wrap"><table><thead><tr><th>ATS</th><th>Runs</th><th>OK</th><th>p50</th><th>p95</th><th>Max</th><th>Timeouts</th></tr></thead><tbody id="aw-ats-tbody"></tbody></table></div></div>
      <div class="card"><div class="card-title"><span>Applied in Window</span></div><div class="table-wrap"><table><thead><tr><th>Company</th><th>Title</th><th>ATS</th><th>Dur</th><th>Fields</th></tr></thead><tbody id="aw-applied-tbody"></tbody></table></div></div>
    </div>
  </div>

  <!-- TAB 7: FIELD GAPS & FORM SCOUT -->
  <div id="tab-field-gaps" class="tab-pane">
    <div class="card" style="margin-bottom: 16px;">
      <div class="card-title"><span>&#128269; Safe Read-Only Form Scout (API or Submit-Blocked Sandbox)</span><span id="scout-status" class="mono">Ready</span></div>
      <div class="filter-bar">
        <input type="text" id="scout-url-input" class="search-input" placeholder="Paste Greenhouse, Ashby, Lever, Breezy, Workday or SmartRecruiters URL...">
        <button class="action-btn" id="btn-run-scout" onclick="runSafeFormScout()">&#128269; Scout Fields (No Submit)</button>
      </div>
      <div id="scout-results" class="table-wrap" style="max-height:320px;font-size:12px;"></div>
    </div>
    <div class="two-col">
      <div class="card"><div class="card-title"><span>Top Captured Field Gaps (out/field-gaps.jsonl)</span><button class="action-btn" onclick="loadFieldGaps()">&#8635; Refresh</button></div><div class="table-wrap"><table><thead><tr><th>Count</th><th>ATS</th><th>Kind</th><th>Question / DOM Label</th><th>Sample / Error</th></tr></thead><tbody id="fg-top-tbody"></tbody></table></div></div>
      <div class="card"><div class="card-title"><span>Recent Validation Pause Snapshots</span></div><div class="table-wrap"><table><thead><tr><th>Time</th><th>ATS</th><th>Company</th><th>Filled</th><th>Gaps</th></tr></thead><tbody id="fg-runs-tbody"></tbody></table></div></div>
    </div>
  </div>

  <!-- TAB 8: AI ROUTER, RESUMES & SAFE OPS -->
  <div id="tab-ops" class="tab-pane">
    <div class="grid-strip">
      <div class="card">
        <div class="card-title"><span>&#128187; Machine RAM &amp; SQLite Queue</span><button class="action-btn" onclick="loadOpsStatus()">&#8635; Refresh</button></div>
        <div id="ops-ram-queue" style="font-size:12.5px;">Loading...</div>
        <div style="margin-top:12px;display:flex;gap:8px;flex-wrap:wrap;">
          <button class="action-btn" onclick="triggerOpsAction('requeue-gh-false-challenge')">&#9851; Safe Requeue GH False-Challenge (<span id="ops-gh-requeue-cnt">0</span>)</button>
          <button class="action-btn" style="border-color:#10b981;color:#10b981;" onclick="triggerOpsAction('start-clean-worker')">&#128640; Launch Clean Worker (No HITL)</button>
        </div>
      </div>
      <div class="card">
        <div class="card-title"><span>&#129504; GroundedModel Free-LLM Pool</span><span id="ops-llm-cache" class="badge badge-accent">0 cached</span></div>
        <div id="ops-llm-list" style="font-size:12px;">Loading...</div>
        <div style="margin-top:12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <button class="action-btn" onclick="testGroundedModelLive()">&#9889; Live Smoke Test LLM</button>
          <span id="ops-llm-test-res" class="mono" style="font-size:11.5px;color:var(--text-muted);"></span>
        </div>
      </div>
    </div>
    <div class="card">
      <div class="card-title"><span>&#128196; Tailored Resume Archetype Vault</span><div style="display:flex;gap:8px;align-items:center;"><span id="ops-resume-summary" class="badge badge-success">--</span><button class="action-btn" onclick="triggerOpsAction('pregenerate-resumes')">&#8635; Regenerate All 10 Resumes</button></div></div>
      <div id="ops-action-banner" style="margin-bottom:8px;font-size:12px;color:var(--accent);"></div>
      <div class="table-wrap"><table><thead><tr><th>File</th><th>Size</th><th>SHA-256</th><th>Updated</th></tr></thead><tbody id="ops-resumes-tbody"></tbody></table></div>
    </div>
  </div>

</div>

<script>
let currentTelemetry = null;
let currentHourly = null;
let currentApplied = null;
let activeRunFilter = 'all';
let activeHourlyFilter = 'all';
let activeAppliedFilter = 'all';
let activeLogFilter = 'all';

function formatDuration(ms) {
  if (!ms || ms <= 0) return '0.0s';
  const sec = ms / 1000;
  if (sec < 60) return sec.toFixed(1) + 's';
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return m + 'm ' + (s < 10 ? '0' : '') + s + 's';
}

function timeAgo(iso) {
  if (!iso) return '--';
  const diff = Date.now() - new Date(iso).getTime();
  if (isNaN(diff)) return '--';
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return sec + 's ago';
  const min = Math.floor(sec / 60);
  if (min < 60) return min + 'm ago';
  const hr = Math.floor(min / 60);
  if (hr < 24) return hr + 'h ago';
  return Math.floor(hr / 24) + 'd ago';
}

function getStatusBadge(status) {
  if (status === 'applied') return '<span class="badge badge-success">Applied</span>';
  if (status === 'failed') return '<span class="badge badge-danger">Failed</span>';
  if (status === 'paused_for_review') return '<span class="badge badge-warning">Paused</span>';
  if (status === 'queued') return '<span class="badge badge-accent">Queued</span>';
  if (status === 'skipped') return '<span class="badge badge-muted">Skipped</span>';
  return '<span class="badge badge-muted">' + escapeHtml(status || 'unknown') + '</span>';
}

// Tab Switching
document.querySelectorAll('.nav-tab').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.nav-tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
    tab.classList.add('active');
    const targetId = tab.dataset.tab;
    const pane = document.getElementById(targetId);
    if (pane) pane.classList.add('active');
  });
});

function updateAppliedJobsUi(data) {
  if (!data) return;
  currentApplied = data;

  const countBadge = document.getElementById('tab-applied-count');
  if (countBadge) countBadge.textContent = data.total || 0;

  const pill = document.getElementById('applied-verified-pill');
  if (pill) pill.textContent = data.observedReceipts || 0;

  const topApplied = document.getElementById('kpi-top-applied');
  if (topApplied) topApplied.textContent = data.total || 0;

  const pCounts = data.providerCounts || {};
  const asEl = document.getElementById('kpi-top-ashby'); if (asEl) asEl.textContent = pCounts.ashby || 0;
  const ghEl = document.getElementById('kpi-top-gh'); if (ghEl) ghEl.textContent = pCounts.greenhouse || 0;
  const wdEl = document.getElementById('kpi-top-wd'); if (wdEl) wdEl.textContent = pCounts.workday || 0;
  const otEl = document.getElementById('kpi-top-other'); if (otEl) otEl.textContent = (pCounts.other || 0) + (pCounts.lever || 0) + (pCounts.smartrecruiters || 0);

  renderAppliedTable();
}

function escapeHtml(value) {
  const element = document.createElement('span');
  element.textContent = String(value ?? '');
  return element.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function safeHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? escapeHtml(url.href) : '#';
  } catch { return '#'; }
}

function renderAppliedTable() {
  if (!currentApplied) return;
  const jobs = currentApplied.jobs || [];
  const searchInput = document.getElementById('applied-search');
  const query = (searchInput?.value || '').toLowerCase().trim();

  const filtered = jobs.filter(j => {
    const prov = (j.provider || '').toLowerCase();
    if (activeAppliedFilter === 'greenhouse' && !prov.includes('greenhouse')) return false;
    if (activeAppliedFilter === 'ashby' && !prov.includes('ashby')) return false;
    if (activeAppliedFilter === 'workday' && !prov.includes('workday')) return false;
    if (activeAppliedFilter === 'other' && (prov.includes('greenhouse') || prov.includes('ashby') || prov.includes('workday'))) return false;

    if (query) {
      const match = (j.company || '').toLowerCase().includes(query) ||
                    (j.title || '').toLowerCase().includes(query) ||
                    (j.provider || '').toLowerCase().includes(query) ||
                    (j.receiptText || '').toLowerCase().includes(query) ||
                    (j.url || '').toLowerCase().includes(query);
      if (!match) return false;
    }
    return true;
  });

  const countEl = document.getElementById('applied-table-count');
  if (countEl) countEl.textContent = filtered.length + ' recorded applications';

  const wrap = document.querySelector('#tab-applied .table-wrap');
  const prevScroll = wrap ? wrap.scrollTop : 0;
  const tbody = document.getElementById('applied-tbody');
  if (!tbody) return;

  if (filtered.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" style="text-align: center; color: var(--text-muted)">No recorded applications matching filter.</td></tr>';
    return;
  }

  tbody.innerHTML = filtered.map(j => {
    const url = safeHttpUrl(j.url || j.receiptUrl);
    return '<tr>' +
      '<td class="mono">' + escapeHtml(timeAgo(j.appliedAt)) + '</td>' +
      '<td><strong>' + escapeHtml(j.company || 'Company') + '</strong>' + (j.location ? '<br><span style="font-size: 11px; color: var(--text-muted);">' + escapeHtml(j.location) + '</span>' : '') + '</td>' +
      '<td>' + escapeHtml(j.title || 'Software Engineer') + '</td>' +
      '<td><span class="badge badge-muted">' + escapeHtml((j.provider || 'ats').toUpperCase()) + '</span></td>' +
      '<td class="mono">' + escapeHtml(j.durationSec || formatDuration(j.durationMs)) + '</td>' +
      '<td style="max-width: 380px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="' + escapeHtml(j.receiptText || '') + '">' +
        (j.receiptObserved ? '<span class="badge badge-success" style="font-size: 10px; margin-right: 4px;">Observed</span> ' : '') +
        escapeHtml(j.receiptText || 'Receipt unavailable') +
      '</td>' +
      '<td><a href="' + url + '" target="_blank" rel="noopener noreferrer" style="color: var(--accent); text-decoration: none; font-size: 11.5px; font-weight: 600;">View Posting &rarr;</a></td>' +
    '</tr>';
  }).join('');

  if (wrap) wrap.scrollTop = prevScroll;
}

function updateTelemetryUi(data) {
  if (!data) return;
  currentTelemetry = data;
  data.queueTotals = data.queueTotals || {};
  data.queuedBreakdown = data.queuedBreakdown || { greenhouse: 0, ashby: 0, lever: 0, smartrecruiters: 0, workday: 0, total: 0 };
  data.window1h = data.window1h || { applied: 0, totalProcessed: 0, failed: 0, paused: 0, avgDurationSec: '0.0', p50DurationSec: '0.0', p95DurationSec: '0.0' };
  data.window24h = data.window24h || { applied: 0, totalProcessed: 0, failed: 0, paused: 0, avgDurationSec: '0.0', p50DurationSec: '0.0', p95DurationSec: '0.0' };
  data.windowAll = data.windowAll || { applied: 0, totalProcessed: 0, failed: 0, paused: 0, avgDurationSec: '0.0', p50DurationSec: '0.0', p95DurationSec: '0.0' };
  data.providerStats = data.providerStats || {};
  data.activeLanes = data.activeLanes || [];

  const syncEl = document.getElementById('last-sync');
  if (syncEl) syncEl.textContent = data.now ? new Date(data.now).toLocaleTimeString() : new Date().toLocaleTimeString();

  const workerBadge = document.getElementById('worker-badge');
  if (workerBadge) {
    if (data.sentinelStopped) {
      workerBadge.className = 'badge badge-danger';
      workerBadge.textContent = '🛑 STOPPED (Flag Set)';
      const pidEl = document.getElementById('kpi-worker-pid');
      if (pidEl) pidEl.textContent = 'STOPPED';
    } else if (data.workerPid) {
      workerBadge.className = 'badge badge-success';
      workerBadge.textContent = 'Active (PID ' + data.workerPid + ')';
      const pidEl = document.getElementById('kpi-worker-pid');
      if (pidEl) pidEl.textContent = data.workerPid;
    } else {
      workerBadge.className = 'badge badge-muted';
      workerBadge.textContent = 'Idle (No Lock)';
      const pidEl = document.getElementById('kpi-worker-pid');
      if (pidEl) pidEl.textContent = 'None';
    }
  }

  // Top strip KPI updates
  const totQ = document.getElementById('kpi-total-queued');
  if (totQ) totQ.textContent = (data.queuedBreakdown.total || data.queueTotals.queued || 0).toLocaleString();

  const qGh = document.getElementById('kpi-q-gh'); if (qGh) qGh.textContent = (data.queuedBreakdown.greenhouse || 0).toLocaleString();
  const qAs = document.getElementById('kpi-q-as'); if (qAs) qAs.textContent = (data.queuedBreakdown.ashby || 0).toLocaleString();
  const qLv = document.getElementById('kpi-q-lv'); if (qLv) qLv.textContent = (data.queuedBreakdown.lever || 0).toLocaleString();
  const qSr = document.getElementById('kpi-q-sr'); if (qSr) qSr.textContent = (data.queuedBreakdown.smartrecruiters || 0).toLocaleString();
  const qWd = document.getElementById('kpi-q-wd'); if (qWd) qWd.textContent = (data.queuedBreakdown.workday || 0).toLocaleString();

  const top1hApp = document.getElementById('kpi-top-1h-applied'); if (top1hApp) top1hApp.textContent = data.window1h.applied;
  const top1hTot = document.getElementById('kpi-top-1h-total'); if (top1hTot) top1hTot.textContent = data.window1h.totalProcessed;
  const top1hFail = document.getElementById('kpi-top-1h-failed'); if (top1hFail) top1hFail.textContent = data.window1h.failed;
  const top1hPause = document.getElementById('kpi-top-1h-paused'); if (top1hPause) top1hPause.textContent = data.window1h.paused;
  const top1hAvg = document.getElementById('kpi-top-1h-avg'); if (top1hAvg) top1hAvg.textContent = data.window1h.avgDurationSec + 's';

  const bAvg = document.getElementById('kpi-top-bench-avg'); if (bAvg) bAvg.textContent = data.windowAll.avgDurationSec + 's';
  const oLead = document.getElementById('kpi-outreach-leads'); if (oLead) oLead.textContent = data.outreachLeads || 0;

  const ifEl = document.getElementById('inflight-box');
  if (ifEl) {
    if (data.inFlightJob) {
      ifEl.innerHTML = '<div style="color: #fff; font-weight: 600; margin-bottom: 4px;">' + escapeHtml(data.inFlightJob.company || 'Company') + ' (' + escapeHtml(data.inFlightJob.lane || 'workday') + ')</div>' +
        '<div class="mono" style="font-size: 11px; color: var(--accent);">' + escapeHtml(data.inFlightJob.jobId || '') + '</div>' +
        '<div style="font-size: 11px; color: var(--text-muted); margin-top: 4px;">Started: ' + escapeHtml(timeAgo(data.inFlightJob.startedAt)) + '</div>';
    } else {
      ifEl.innerHTML = '<span style="color: var(--text-muted);">Idle (Waiting for next cycle)</span>';
    }
  }

  const pbody = document.getElementById('provider-tbody');
  if (pbody) {
    const provKeys = Object.keys(data.providerStats || {});
    if (provKeys.length === 0) {
      pbody.innerHTML = '<tr><td colspan="7" style="color: var(--text-muted)">No provider runs recorded yet</td></tr>';
    } else {
      pbody.innerHTML = provKeys.map(k => {
        const p = data.providerStats[k];
        return '<tr>' +
          '<td><strong>' + escapeHtml(k.toUpperCase()) + '</strong></td>' +
          '<td class="mono">' + escapeHtml(p.runs) + '</td>' +
          '<td class="mono" style="color: var(--success)">' + escapeHtml(p.applied) + '</td>' +
          '<td class="mono">' + escapeHtml(p.avgSec) + 's</td>' +
          '<td class="mono" style="color: var(--accent)">' + escapeHtml(p.fastestSec) + 's</td>' +
          '<td class="mono">' + escapeHtml(p.slowestSec) + 's</td>' +
          '<td class="mono">' + escapeHtml(p.p95Sec) + 's</td>' +
        '</tr>';
      }).join('');
    }
  }

  const sbEl = document.getElementById('scoreboard-content');
  if (sbEl) {
    const sb = data.scoreboard || {};
    const issues = Array.isArray(sb.issues) ? sb.issues : [];
    if (issues.length === 0) {
      sbEl.innerHTML = '<span style="color: var(--text-muted)">No active park issues recorded.</span>';
    } else {
      sbEl.innerHTML = issues.slice(0, 5).map(iss => {
        return '<div style="margin-bottom: 6px; padding: 4px 0; border-bottom: 1px solid var(--border)">' +
          '<div style="font-weight: 600; color: #fff;">' + escapeHtml(iss.error || iss.reason || 'Issue') + '</div>' +
          '<div style="font-size: 11px; color: var(--text-muted)">Count: ' + escapeHtml(iss.count || 0) + ' | Pct: ' + escapeHtml(iss.percentage || '0%') + '</div>' +
        '</div>';
      }).join('');
    }
  }

  renderRunsTable();
  renderLogs();
}

function updateHourlyJobsUi(data) {
  if (!data) return;
  currentHourly = data;

  const syncEl = document.getElementById('hourly-sync-time');
  if (syncEl) syncEl.textContent = data.lastSyncAt ? timeAgo(data.lastSyncAt) : '--';

  const h1 = document.getElementById('kpi-hourly-1h'); if (h1) h1.textContent = data.discovered1h || 0;
  const h24 = document.getElementById('kpi-hourly-24h'); if (h24) h24.textContent = data.discovered24h || 0;
  const hApp = document.getElementById('kpi-hourly-applied'); if (hApp) hApp.textContent = data.appliedHourlyCount || 0;
  const hQue = document.getElementById('kpi-hourly-queued'); if (hQue) hQue.textContent = data.queuedHourlyCount || 0;

  const pillsEl = document.getElementById('hourly-sources-pills');
  if (pillsEl) {
    const srcMap = data.bySource || {};
    pillsEl.innerHTML = Object.keys(srcMap).map(k => {
      return '<span class="kpi-pill"><strong>' + escapeHtml(k.replace(/_/g, ' ').toUpperCase()) + '</strong>: <span style="color: var(--accent)">' + escapeHtml(srcMap[k]) + '</span></span>';
    }).join('') || '<span class="kpi-pill">No discovery events yet</span>';
  }

  renderHourlyTable();
}

function renderHourlyTable() {
  if (!currentHourly) return;
  const jobs = currentHourly.jobs || [];
  const searchInput = document.getElementById('hourly-search');
  const query = (searchInput?.value || '').toLowerCase().trim();

  const filtered = jobs.filter(j => {
    if (activeHourlyFilter === 'applied' && j.status !== 'applied') return false;
    if (activeHourlyFilter === 'queued' && j.status !== 'queued') return false;
    if (activeHourlyFilter === 'paused' && j.status !== 'paused_for_review') return false;

    if (query) {
      const match = (j.company || '').toLowerCase().includes(query) ||
                    (j.title || '').toLowerCase().includes(query) ||
                    (j.provider || '').toLowerCase().includes(query) ||
                    (j.hourlySource || '').toLowerCase().includes(query) ||
                    (j.reason || '').toLowerCase().includes(query);
      if (!match) return false;
    }
    return true;
  });

  const countEl = document.getElementById('hourly-table-count');
  if (countEl) countEl.textContent = filtered.length + ' fresh jobs';

  const wrap = document.querySelector('#tab-hourly .table-wrap');
  const prevScroll = wrap ? wrap.scrollTop : 0;
  const tbody = document.getElementById('hourly-tbody');
  if (!tbody) return;
  if (filtered.length === 0) {
    tbody.innerHTML = '<tr><td colspan="8" style="text-align: center; color: var(--text-muted)">No fresh hourly jobs matching filter.</td></tr>';
    return;
  }

  tbody.innerHTML = filtered.map(j => {
    return '<tr>' +
      '<td class="mono">' + escapeHtml(timeAgo(j.discoveredAt)) + '</td>' +
      '<td><strong>' + escapeHtml(j.company || 'Company') + '</strong></td>' +
      '<td>' + escapeHtml(j.title || 'Software Engineer') + '</td>' +
      '<td><span class="badge badge-muted">' + escapeHtml(j.provider || 'ats') + '</span></td>' +
      '<td><span class="badge badge-accent">' + escapeHtml(j.hourlySource || 'github_hunt') + '</span></td>' +
      '<td class="mono">' + escapeHtml(formatDuration(j.durationMs)) + '</td>' +
      '<td>' + getStatusBadge(j.status) + '</td>' +
      '<td style="max-width: 280px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="' + escapeHtml(j.reason || '') + '">' +
        escapeHtml(j.reason || '--') +
      '</td>' +
    '</tr>';
  }).join('');

  if (wrap) wrap.scrollTop = prevScroll;
}

function renderRunsTable() {
  if (!currentTelemetry) return;
  const runs = currentTelemetry.recentRuns || [];
  const searchInput = document.getElementById('run-search');
  const query = (searchInput?.value || '').toLowerCase().trim();

  const filtered = runs.filter(r => {
    if (activeRunFilter === 'applied' && r.status !== 'applied') return false;
    if (activeRunFilter === 'failed' && r.status !== 'failed') return false;
    if (activeRunFilter === 'paused' && r.status !== 'paused_for_review') return false;
    if (activeRunFilter === 'skipped' && r.status !== 'skipped') return false;

    if (query) {
      const match = (r.company || '').toLowerCase().includes(query) ||
                    (r.title || '').toLowerCase().includes(query) ||
                    (r.provider || '').toLowerCase().includes(query) ||
                    (r.reason || '').toLowerCase().includes(query) ||
                    (r.lane || '').toLowerCase().includes(query);
      if (!match) return false;
    }
    return true;
  });

  const countEl = document.getElementById('runs-count');
  if (countEl) countEl.textContent = filtered.length + ' runs';

  const wrap = document.getElementById('runs-table-wrap');
  const prevScroll = wrap ? wrap.scrollTop : 0;
  const tbody = document.getElementById('runs-tbody');
  if (!tbody) return;
  if (filtered.length === 0) {
    tbody.innerHTML = '<tr><td colspan="9" style="text-align: center; color: var(--text-muted)">No matching job runs found.</td></tr>';
    return;
  }

  tbody.innerHTML = filtered.map(r => {
    let proofTag = '';
    if (r.receiptVerified) {
      proofTag = '<span class="badge badge-success" style="font-size: 10px; margin-right: 4px;">Receipt recorded</span> ';
    }

    return '<tr>' +
      '<td class="mono">' + escapeHtml(timeAgo(r.finishedAt)) + '</td>' +
      '<td><strong>' + escapeHtml(r.company || 'Unknown') + '</strong></td>' +
      '<td>' + escapeHtml(r.title || 'Software Engineer') + '</td>' +
      '<td><span class="badge badge-muted">' + escapeHtml(r.provider || 'ats') + '</span></td>' +
      '<td class="mono">' + escapeHtml(r.lane || 'default') + '</td>' +
      '<td class="mono">' + escapeHtml(formatDuration(r.durationMs)) + '</td>' +
      '<td class="mono">' + escapeHtml(r.fieldsFilled || 0) + '</td>' +
      '<td>' + getStatusBadge(r.status) + '</td>' +
      '<td style="max-width: 280px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="' + escapeHtml(r.reason || '') + '">' +
        proofTag + escapeHtml(r.reason || '--') +
      '</td>' +
    '</tr>';
  }).join('');

  if (wrap) wrap.scrollTop = prevScroll;
}

function renderLogs() {
  if (!currentTelemetry) return;
  const consoleEl = document.getElementById('log-console');
  if (!consoleEl) return;
  const allLines = currentTelemetry.logLines || [];
  const searchInput = document.getElementById('log-search');
  const query = (searchInput?.value || '').toLowerCase().trim();

  const filtered = allLines.filter(line => {
    if (!line) return false;
    const l = String(line).toLowerCase();
    if (activeLogFilter === 'applied' && !l.includes('applied') && !l.includes('submitted')) return false;
    if (activeLogFilter === 'error' && !l.includes('fail') && !l.includes('error') && !l.includes('timed out')) return false;
    if (activeLogFilter === 'hitl' && !l.includes('popup') && !l.includes('hitl') && !l.includes('human')) return false;
    if (query && !l.includes(query)) return false;
    return true;
  });

  consoleEl.innerHTML = filtered.map(line => {
    let cls = '';
    const l = String(line).toLowerCase();
    if (l.includes('applied') || l.includes('submitted')) cls = 'log-line-applied';
    else if (l.includes('fail') || l.includes('error') || l.includes('timed out')) cls = 'log-line-error';
    else if (l.includes('warn') || l.includes('cooldown') || l.includes('deferring')) cls = 'log-line-warn';
    else if (l.includes('[drain') || l.includes('started')) cls = 'log-line-info';
    return '<span class="' + cls + '">' + escapeHtml(line) + '</span>';
  }).join(String.fromCharCode(10));

  const autoScroll = document.getElementById('log-autoscroll');
  if (autoScroll && autoScroll.checked) {
    consoleEl.scrollTop = consoleEl.scrollHeight;
  }
}

// Event Listeners for Filters
document.querySelectorAll('[data-filter]').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('[data-filter]').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    activeRunFilter = (btn).dataset.filter || 'all';
    renderRunsTable();
  });
});

document.querySelectorAll('[data-applied-filter]').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('[data-applied-filter]').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    activeAppliedFilter = (btn).dataset.appliedFilter || 'all';
    renderAppliedTable();
  });
});

document.querySelectorAll('[data-hourly-filter]').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('[data-hourly-filter]').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    activeHourlyFilter = (btn).dataset.hourlyFilter || 'all';
    renderHourlyTable();
  });
});

document.querySelectorAll('[data-log-filter]').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('[data-log-filter]').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    activeLogFilter = (btn).dataset.logFilter || 'all';
    renderLogs();
  });
});

document.getElementById('run-search')?.addEventListener('input', renderRunsTable);
document.getElementById('hourly-search')?.addEventListener('input', renderHourlyTable);
document.getElementById('applied-search')?.addEventListener('input', renderAppliedTable);
document.getElementById('log-search')?.addEventListener('input', renderLogs);

// Header Action Buttons
const btnHeaderSync = document.getElementById('btn-header-sync');
if (btnHeaderSync) {
  btnHeaderSync.addEventListener('click', async () => {
    btnHeaderSync.textContent = 'Syncing...';
    try {
      const res = await fetch('/api/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'sync-hourly' })
      });
      if (res.ok) {
        btnHeaderSync.textContent = 'Synced!';
        setTimeout(() => { btnHeaderSync.textContent = '⚡ Sync Hourly'; }, 2000);
        pollHourlyJobs();
      } else {
        btnHeaderSync.textContent = 'Error';
      }
    } catch {
      btnHeaderSync.textContent = 'Network Error';
    }
  });
}

const btnHeaderRequeue = document.getElementById('btn-header-requeue');
if (btnHeaderRequeue) {
  btnHeaderRequeue.addEventListener('click', async () => {
    btnHeaderRequeue.textContent = 'Requeuing...';
    try {
      const res = await fetch('/api/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'requeue-recoverable' })
      });
      if (res.ok) {
        const ret = await res.json();
        btnHeaderRequeue.textContent = 'Recovered ' + (ret.recoveredCount || 0) + '!';
        setTimeout(() => { btnHeaderRequeue.textContent = '♻️ Requeue Recoverable'; }, 2500);
        pollTelemetry();
      } else {
        btnHeaderRequeue.textContent = 'Error';
      }
    } catch {
      btnHeaderRequeue.textContent = 'Network Error';
    }
  });
}

const btnHeaderResetDiag = document.getElementById('btn-header-reset-diag');
if (btnHeaderResetDiag) {
  btnHeaderResetDiag.addEventListener('click', async () => {
    if (!confirm('Are you sure you want to reset the overnight errors log?')) return;
    btnHeaderResetDiag.textContent = 'Resetting...';
    try {
      const res = await fetch('/api/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'reset-diagnostics' })
      });
      if (res.ok) {
        btnHeaderResetDiag.textContent = 'Reset Done!';
        setTimeout(() => { btnHeaderResetDiag.textContent = '🧹 Reset Diagnostics'; }, 2000);
        pollOvernightErrors();
      } else {
        btnHeaderResetDiag.textContent = 'Error';
      }
    } catch {
      btnHeaderResetDiag.textContent = 'Network Error';
    }
  });
}

const btnHeaderStopDaemon = document.getElementById('btn-header-stop-daemon');
if (btnHeaderStopDaemon) {
  btnHeaderStopDaemon.addEventListener('click', async () => {
    if (!confirm('Explicitly stop the auto-apply daemon? This sets STOP_AUTOAPPLY.flag and terminates workers.')) return;
    btnHeaderStopDaemon.textContent = 'Stopping...';
    try {
      const res = await fetch('/api/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'explicit-stop' })
      });
      if (res.ok) {
        btnHeaderStopDaemon.textContent = '🛑 Stopped (Flag Set)';
        setTimeout(() => { btnHeaderStopDaemon.textContent = '🛑 Explicit Stop Daemon'; }, 3000);
        pollTelemetry();
      } else {
        btnHeaderStopDaemon.textContent = 'Error';
      }
    } catch {
      btnHeaderStopDaemon.textContent = 'Network Error';
    }
  });
}

const btnHeaderResumeDaemon = document.getElementById('btn-header-resume-daemon');
if (btnHeaderResumeDaemon) {
  btnHeaderResumeDaemon.addEventListener('click', async () => {
    btnHeaderResumeDaemon.textContent = 'Resuming...';
    try {
      const res = await fetch('/api/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'resume-sticky' })
      });
      if (res.ok) {
        btnHeaderResumeDaemon.textContent = '▶️ Resumed!';
        setTimeout(() => { btnHeaderResumeDaemon.textContent = '▶️ Resume Sticky Daemon'; }, 3000);
        pollTelemetry();
      } else {
        btnHeaderResumeDaemon.textContent = 'Error';
      }
    } catch {
      btnHeaderResumeDaemon.textContent = 'Network Error';
    }
  });
}

const syncBtn = document.getElementById('btn-trigger-sync');
if (syncBtn) {
  syncBtn.addEventListener('click', async () => {
    syncBtn.textContent = 'Syncing...';
    try {
      const res = await fetch('/api/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'sync-hourly' })
      });
      if (res.ok) {
        syncBtn.textContent = 'Synced!';
        setTimeout(() => { syncBtn.textContent = '🔄 Sync Hourly Now'; }, 2000);
        pollHourlyJobs();
      } else {
        syncBtn.textContent = 'Sync Error';
      }
    } catch {
      syncBtn.textContent = 'Network Error';
    }
  });
}

async function pollTelemetry() {
  try {
    const res = await fetch('/api/telemetry');
    if (res.ok) {
      const data = await res.json();
      updateTelemetryUi(data);
    }
  } catch (err) {
    console.error('Telemetry fetch error:', err);
  } finally {
    setTimeout(pollTelemetry, 3000);
  }
}

async function pollHourlyJobs() {
  try {
    const res = await fetch('/api/hourly-jobs');
    if (res.ok) {
      const data = await res.json();
      updateHourlyJobsUi(data);
    }
  } catch (err) {
    console.error('Hourly jobs fetch error:', err);
  } finally {
    setTimeout(pollHourlyJobs, 3000);
  }
}

async function pollAppliedJobs() {
  try {
    const res = await fetch('/api/applied-jobs');
    if (res.ok) {
      const data = await res.json();
      updateAppliedJobsUi(data);
    }
  } catch (err) {
    console.error('Applied jobs fetch error:', err);
  } finally {
    setTimeout(pollAppliedJobs, 3000);
  }
}

function updateOvernightErrorsUi(data) {
  if (!data) return;
  var syncEl = document.getElementById('overnight-errors-sync');
  if (syncEl && data.generatedAt) syncEl.innerText = 'Generated: ' + new Date(data.generatedAt).toLocaleTimeString();

  var pillsEl = document.getElementById('overnight-categories-pills');
  if (pillsEl) {
    if (!data.topFailureCategories || data.topFailureCategories.length === 0) {
      pillsEl.innerHTML = '<span class="kpi-pill" style="color: var(--success)">0 Overnight Failures Logged</span>';
    } else {
      pillsEl.innerHTML = data.topFailureCategories.map(function(c) {
        return '<span class="kpi-pill"><strong>' + escapeHtml(c.category) + '</strong>: <span style="color: var(--danger)">' + escapeHtml(c.count) + '</span> (' + escapeHtml(c.percentage) + ')</span>';
      }).join('');
    }
  }

  var qTbody = document.getElementById('unmapped-questions-tbody');
  if (qTbody) {
    if (!data.topUnknownQuestions || data.topUnknownQuestions.length === 0) {
      qTbody.innerHTML = '<tr><td colspan="5" style="text-align: center; color: var(--text-muted)">No unmapped questions.</td></tr>';
    } else {
      qTbody.innerHTML = data.topUnknownQuestions.slice(0, 15).map(function(q) {
        var optStr = q.options && q.options.length ? q.options.slice(0, 3).join(', ') : '-';
        return '<tr><td>' + escapeHtml(q.rank) + '</td><td style="font-weight: 600;">' + escapeHtml(q.questionText) + '</td><td><span class="badge badge-accent">' + escapeHtml(q.widgetKind) + '</span></td><td class="mono" style="font-weight: 700;">' + escapeHtml(q.count) + '</td><td style="color: var(--text-muted); font-size: 11px;">' + escapeHtml(optStr) + '</td></tr>';
      }).join('');
    }
  }

  var bTbody = document.getElementById('missed-buttons-tbody');
  if (bTbody) {
    if (!data.missedButtonStalls || data.missedButtonStalls.length === 0) {
      bTbody.innerHTML = '<tr><td colspan="4" style="text-align: center; color: var(--text-muted)">No button selector misses or stalls.</td></tr>';
    } else {
      bTbody.innerHTML = data.missedButtonStalls.slice(0, 10).map(function(s) {
        var valBanner = s.validationErrors && s.validationErrors.length ? s.validationErrors[0] : s.errorMessage;
        var btns = s.visibleButtons && s.visibleButtons.length ? s.visibleButtons.slice(0, 2).map(function(b) {
          return '&lt;' + escapeHtml(b.tag || 'btn') + '&gt; "' + escapeHtml(b.text || '') + '" [' + escapeHtml(b.dataAutomationId || (typeof b.className === 'string' ? b.className.slice(0, 15) : 'btn')) + ']';
        }).join('<br>') : '-';
        return '<tr><td><strong>' + escapeHtml(s.company) + '</strong><br><span style="font-size: 10.5px; color: var(--text-muted);">' + escapeHtml(s.provider) + '</span></td><td>Step ' + escapeHtml(s.stepNumber) + ': ' + escapeHtml(s.stepHeading || 'Form') + '</td><td style="color: var(--warning); font-size: 11px;">' + escapeHtml(valBanner) + '</td><td class="mono" style="font-size: 10.5px;">' + btns + '</td></tr>';
      }).join('');
    }
  }
}

async function pollOvernightErrors() {
  try {
    var res = await fetch('/api/overnight-errors');
    if (res.ok) {
      var data = await res.json();
      updateOvernightErrorsUi(data);
    }
  } catch (err) {
    console.error('Overnight errors fetch error:', err);
  } finally {
    setTimeout(pollOvernightErrors, 4000);
  }
}

// Initial bootstrap triggers
if (window.__INITIAL_TELEMETRY__) {
  try { updateTelemetryUi(window.__INITIAL_TELEMETRY__); } catch (e) { console.error('Initial telemetry render err:', e); }
}
if (window.__INITIAL_APPLIED__) {
  try { updateAppliedJobsUi(window.__INITIAL_APPLIED__); } catch (e) { console.error('Initial applied render err:', e); }
}
if (window.__INITIAL_HOURLY__) {
  try { updateHourlyJobsUi(window.__INITIAL_HOURLY__); } catch (e) { console.error('Initial hourly render err:', e); }
}
if (window.__INITIAL_OVERNIGHT_ERRORS__) {
  try { updateOvernightErrorsUi(window.__INITIAL_OVERNIGHT_ERRORS__); } catch (e) { console.error('Initial overnight errors render err:', e); }
}

let currentOutreachLeads = [];
function updateOutreachLeadsUi(leads) {
  if (!Array.isArray(leads)) return;
  currentOutreachLeads = leads;
  const countEl = document.getElementById('outreach-tab-count');
  if (countEl) countEl.textContent = leads.length;
  const syncLabel = document.getElementById('outreach-sync-label');
  if (syncLabel) syncLabel.textContent = 'Updated: ' + new Date().toLocaleTimeString() + ' (' + leads.length + ' leads ready)';

  const tbody = document.getElementById('outreach-tbody');
  if (!tbody) return;
  if (leads.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" style="padding:16px;text-align:center;color:var(--text-muted);">No outreach leads available. Run scripts/backfill-applied-outreach.ts to backfill.</td></tr>';
    return;
  }

  tbody.innerHTML = leads.map(function(lead, idx) {
    const escapedSubject = escapeHtml(lead.subject || '');
    const escapedBody = encodeURIComponent(lead.body || '');
    const mailto = 'mailto:' + encodeURIComponent(lead.targetEmail || '') + '?subject=' + encodeURIComponent(lead.subject || '') + '&body=' + escapedBody;
    const mxBadge = lead.mxVerified
      ? '<span class="badge badge-success">' + escapeHtml(lead.mxProvider || 'MX OK') + '</span>'
      : '<span class="badge badge-warning">' + escapeHtml(lead.mxProvider || 'Unverified') + '</span>';
    return '<tr style="border-bottom:1px solid var(--border);">' +
      '<td style="padding:8px;"><strong>' + escapeHtml(lead.company) + '</strong><br><span style="font-size:10px;color:var(--text-muted);">' + escapeHtml(lead.archetype || '') + '</span></td>' +
      '<td style="padding:8px;">' + escapeHtml(lead.roleTitle) + '</td>' +
      '<td style="padding:8px;" class="mono">' + escapeHtml(lead.targetEmail) + '</td>' +
      '<td style="padding:8px;">' + mxBadge + '</td>' +
      '<td style="padding:8px;max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="' + escapedSubject + '">' + escapedSubject + '</td>' +
      '<td style="padding:8px;white-space:nowrap;">' +
        '<button class="btn btn-sm btn-outline copy-outreach-body" data-index="' + idx + '" style="padding:3px 8px;font-size:11px;margin-right:4px;">Copy Body</button>' +
        '<a href="' + escapeHtml(mailto) + '" target="_blank" rel="noopener noreferrer" class="btn btn-sm" style="display:inline-block;padding:3px 8px;font-size:11px;background:var(--accent);color:#fff;text-decoration:none;border-radius:4px;">Open Mailto</a>' +
      '</td>' +
    '</tr>';
  }).join('');
  tbody.querySelectorAll('.copy-outreach-body').forEach(function(button) {
    button.addEventListener('click', function() {
      const lead = currentOutreachLeads[Number(button.dataset.index)];
      if (lead) navigator.clipboard.writeText(lead.body || '').then(function() { alert('Copied email body!'); });
    });
  });
}

async function pollOutreachLeads() {
  try {
    const res = await fetch('/api/outreach-leads');
    if (res.ok) {
      const data = await res.json();
      updateOutreachLeadsUi(data);
    }
  } catch (err) {
    console.error('Outreach leads fetch error:', err);
  } finally {
    setTimeout(pollOutreachLeads, 10000);
  }
}

async function triggerOutreachBatch(isDryRun) {
  const statusEl = document.getElementById('outreach-action-status');
  if (statusEl) statusEl.textContent = isDryRun ? 'Running dry-run...' : 'Sending live emails...';
  try {
    const res = await fetch('/api/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: isDryRun ? 'outreach-dry-run' : 'outreach-send', limit: 5 })
    });
    const data = await res.json();
    if (data.ok) {
      if (statusEl) statusEl.textContent = (isDryRun ? 'Dry-run passed: ' : 'Live sent: ') + (data.sentCount || data.eligibleCount || 0) + ' emails.';
      alert((isDryRun ? 'Dry-Run Complete: ' : 'Live Outreach Complete: ') + JSON.stringify(data.items ? data.items.map(function(i){ return i.company + ' -> ' + i.targetEmail; }) : [], null, 2));
    } else {
      if (statusEl) statusEl.textContent = 'Error: ' + (data.error || 'Failed');
    }
  } catch (err) {
    if (statusEl) statusEl.textContent = 'Error triggering outreach: ' + err.message;
  }
}

function updateInboxLifecycleUi(events) {
  if (!Array.isArray(events)) return;
  const urgentEvents = events.filter(function(e) {
    return e.stage === 'INTERVIEW_OR_OA_INVITE' || e.stage === 'RECRUITER_DIRECT_REPLY';
  });
  const banner = document.getElementById('inbox-interview-banner');
  if (!banner) return;
  if (urgentEvents.length > 0) {
    banner.style.display = 'block';
    const subTitle = document.getElementById('inbox-banner-subtitle');
    if (subTitle) {
      subTitle.textContent = urgentEvents.length + ' urgent lifecycle event(s) detected: ' + urgentEvents.map(function(e) {
        return (e.fromDomain || e.company || e.fromAddress);
      }).join(', ');
    }
    const pillsContainer = document.getElementById('inbox-banner-pills');
    if (pillsContainer) {
      pillsContainer.innerHTML = urgentEvents.slice(0, 4).map(function(e) {
        const tag = e.stage === 'INTERVIEW_OR_OA_INVITE' ? '🎯 OA/Interview' : '💬 Recruiter Reply';
        return '<span class="badge badge-success" style="font-size: 11px; padding: 4px 8px;" title="' + escapeHtml(e.snippet || '') + '">' + tag + ': ' + escapeHtml(e.fromDomain || e.company || e.fromAddress) + '</span>';
      }).join('');
    }
  } else {
    banner.style.display = 'none';
  }
}

async function pollInboxLifecycle() {
  try {
    const res = await fetch('/api/inbox-lifecycle');
    if (res.ok) {
      const data = await res.json();
      updateInboxLifecycleUi(data.events || []);
    }
  } catch (err) {
    console.error('Inbox lifecycle fetch error:', err);
  } finally {
    setTimeout(pollInboxLifecycle, 5000);
  }
}

let activeAuditHours = 4;
document.querySelectorAll('.audit-hrs-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.audit-hrs-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    activeAuditHours = Number(btn.dataset.hours) || 4;
    loadAuditWindow();
  });
});

async function loadAuditWindow() {
  try {
    const res = await fetch('/api/audit-window?hours=' + encodeURIComponent(activeAuditHours));
    if (!res.ok) return;
    const d = await res.json();
    const rate = d.currentTotal ? ((d.currentApplied / d.currentTotal) * 100).toFixed(1) + '%' : '0.0%';
    document.getElementById('audit-summary-pill').textContent = 'Last ' + d.hours + 'h vs prior ' + d.hours + 'h';
    document.getElementById('aw-cur-applied').textContent = d.currentApplied;
    document.getElementById('aw-cur-total').textContent = d.currentTotal;
    document.getElementById('aw-cur-rate').textContent = rate;
    document.getElementById('aw-prev-applied').textContent = d.priorApplied;
    document.getElementById('aw-prev-total').textContent = d.priorTotal;
    document.getElementById('aw-new-count').textContent = (d.newErrors || []).length;
    document.getElementById('aw-res-count').textContent = (d.resolvedErrors || []).length;
    const renderList = (id, items, fmt) => { const el = document.getElementById(id); if (el) el.innerHTML = items.length ? items.map(fmt).join('') : '<div style="color:var(--text-muted);">(none)</div>'; };
    renderList('aw-new-list', d.newErrors || [], x => '<div style="padding:4px 0;border-bottom:1px solid var(--border);"><strong style="color:var(--danger);">+' + x.count + '</strong> ' + escapeHtml(x.key) + '</div>');
    renderList('aw-pers-list', d.persistentErrors || [], x => '<div style="padding:4px 0;border-bottom:1px solid var(--border);"><strong style="color:var(--warning);">' + x.count + 'x</strong> <span class="mono" style="color:var(--text-muted);">(was ' + x.prev + 'x, ' + (x.delta >= 0 ? '+' : '') + x.delta + ')</span> ' + escapeHtml(x.key) + '</div>');
    renderList('aw-res-list', d.resolvedErrors || [], x => '<div style="padding:4px 0;border-bottom:1px solid var(--border);"><strong style="color:var(--success);">0x</strong> <span class="mono" style="color:var(--text-muted);">(was ' + x.prev + 'x)</span> ' + escapeHtml(x.key) + '</div>');
    const atsBody = document.getElementById('aw-ats-tbody');
    if (atsBody) atsBody.innerHTML = (d.atsHealth || []).map(a => '<tr><td><strong>' + escapeHtml(a.ats) + '</strong></td><td class="mono">' + a.total + '</td><td class="mono" style="color:var(--success);">' + a.applied + '</td><td class="mono">' + a.p50s + 's</td><td class="mono">' + a.p95s + 's</td><td class="mono">' + a.maxs + 's</td><td class="mono" style="color:' + (a.timeouts ? 'var(--danger)' : 'var(--text-muted)') + ';">' + a.timeouts + '</td></tr>').join('') || '<tr><td colspan="7" style="color:var(--text-muted);">No attempts in window</td></tr>';
    const appBody = document.getElementById('aw-applied-tbody');
    if (appBody) appBody.innerHTML = (d.appliedItems || []).map(r => '<tr><td><strong>' + escapeHtml(r.company) + '</strong></td><td>' + escapeHtml(r.title) + '</td><td>' + escapeHtml(r.provider) + '</td><td class="mono">' + formatDuration(r.durationMs) + '</td><td class="mono">' + (r.fieldsFilled || 0) + '/' + (r.fieldsFound || 0) + '</td></tr>').join('') || '<tr><td colspan="5" style="color:var(--text-muted);">No applications in this window yet</td></tr>';
  } catch (e) { console.error('Audit window err:', e); }
}

async function loadFieldGaps() {
  try {
    const res = await fetch('/api/field-gaps');
    if (!res.ok) return;
    const d = await res.json();
    const topBody = document.getElementById('fg-top-tbody');
    if (topBody) topBody.innerHTML = (d.topGaps || []).map(g => '<tr><td class="mono" style="font-weight:700;color:var(--warning);">' + g.count + 'x</td><td>' + escapeHtml(g.ats) + '</td><td><span class="badge badge-muted">' + escapeHtml(g.kind) + '</span></td><td>' + escapeHtml(g.label) + '</td><td style="font-size:11.5px;color:var(--text-muted);">' + escapeHtml(g.sampleCompany + (g.error ? ' - ' + g.error : '')) + '</td></tr>').join('') || '<tr><td colspan="5" style="color:var(--text-muted);">No captured field gaps yet</td></tr>';
    const runsBody = document.getElementById('fg-runs-tbody');
    if (runsBody) runsBody.innerHTML = (d.recentRuns || []).map(r => '<tr><td class="mono">' + escapeHtml(timeAgo(r.ts)) + '</td><td>' + escapeHtml(r.ats) + '</td><td><a href="' + escapeHtml(r.url) + '" target="_blank" rel="noopener noreferrer" style="color:var(--accent);text-decoration:none;">' + escapeHtml(r.company || r.ats) + '</a></td><td class="mono">' + (r.fieldsFilled || 0) + '/' + (r.fieldsFound || 0) + '</td><td class="mono">' + r.failedCount + 'f / ' + r.invalidCount + 'i</td></tr>').join('') || '<tr><td colspan="5" style="color:var(--text-muted);">No snapshots yet</td></tr>';
  } catch (e) { console.error('Field gaps err:', e); }
}

async function runSafeFormScout() {
  const inputEl = document.getElementById('scout-url-input');
  const stEl = document.getElementById('scout-status');
  const outEl = document.getElementById('scout-results');
  const url = (inputEl?.value || '').trim();
  if (!url) { if (stEl) stEl.textContent = 'Enter a URL first'; return; }
  if (stEl) stEl.textContent = 'Scouting (read-only, no submit)...';
  if (outEl) outEl.innerHTML = '';
  try {
    const res = await fetch('/api/scout-url', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) });
    const d = await res.json();
    if (!res.ok || !d.ok) { if (stEl) stEl.textContent = 'Error: ' + (d.error || 'Failed'); return; }
    if (stEl) stEl.textContent = 'Mode: ' + (d.report?.mode || 'scout');
    if (Array.isArray(d.report?.questions)) {
      outEl.innerHTML = '<table><thead><tr><th>Req</th><th>Question</th><th>Fields / Options</th></tr></thead><tbody>' + d.report.questions.map(q => '<tr><td>' + (q.required ? '<span class="badge badge-danger">REQ</span>' : '<span class="badge badge-muted">opt</span>') + '</td><td>' + escapeHtml(q.label) + '</td><td class="mono">' + escapeHtml((q.fields || []).map(f => f.type + (f.values?.length ? ' [' + f.values.slice(0, 6).join(', ') + ']' : '')).join(' | ')) + '</td></tr>').join('') + '</tbody></table>';
    } else if (Array.isArray(d.report?.pages)) {
      outEl.innerHTML = d.report.pages.map(pg => '<div style="margin-bottom:10px;"><strong>Page ' + pg.pageIndex + ' (' + pg.fields.length + ' fields)</strong><table><thead><tr><th>Req</th><th>Type</th><th>Label</th><th>Options</th></tr></thead><tbody>' + pg.fields.map(f => '<tr><td>' + (f.required ? '<span class="badge badge-danger">REQ</span>' : '<span class="badge badge-muted">opt</span>') + '</td><td class="mono">' + escapeHtml(f.tag + '[' + f.type + ']') + '</td><td>' + escapeHtml(f.label) + '</td><td style="color:var(--text-muted);">' + escapeHtml((f.options || []).slice(0, 8).join(', ')) + '</td></tr>').join('') + '</tbody></table></div>').join('');
    } else {
      outEl.innerHTML = '<pre class="mono">' + escapeHtml(JSON.stringify(d.report, null, 2).slice(0, 4000)) + '</pre>';
    }
  } catch (e) { if (stEl) stEl.textContent = 'Error: ' + e.message; }
}

async function loadOpsStatus() {
  try {
    const res = await fetch('/api/ops-status');
    if (!res.ok) return;
    const d = await res.json();
    const rq = document.getElementById('ops-ram-queue');
    if (rq) {
      const sc = d.queue?.statusCounts || {};
      rq.innerHTML = '<div><strong>RAM:</strong> ' + d.ram.freeGb + ' GB free / ' + d.ram.totalGb + ' GB total (' + d.ram.cpus + ' CPUs, Dashboard RSS ' + d.ram.nodeRssMb + ' MB)</div>' +
        '<div style="margin-top:6px;"><strong>SQLite:</strong> Applied=<strong>' + (sc.applied || 0) + '</strong> | Queued=<strong>' + (sc.queued || 0) + '</strong> | Paused=<strong>' + (sc.paused_for_review || 0) + '</strong> | Skipped=' + (sc.skipped || 0) + ' | Failed=' + (sc.failed || 0) + '</div>';
    }
    const ghCnt = document.getElementById('ops-gh-requeue-cnt');
    if (ghCnt) ghCnt.textContent = d.queue?.ghSafeRequeueCount || 0;
    const cacheEl = document.getElementById('ops-llm-cache');
    if (cacheEl) cacheEl.textContent = (d.llm?.cacheEntries || 0) + ' cached';
    const llmList = document.getElementById('ops-llm-list');
    if (llmList) llmList.innerHTML = (d.llm?.providers || []).map(p => '<div style="padding:3px 0;"><span class="badge badge-success">READY</span> <strong>' + escapeHtml(p.name) + '</strong> <span class="mono" style="color:var(--text-muted);">(' + p.rpmLimit + ' RPM / ' + p.rpdLimit + ' RPD)</span></div>').join('') || 'No external LLM keys active';
    const rsSum = document.getElementById('ops-resume-summary');
    if (rsSum) rsSum.textContent = (d.resumes?.uniqueHashes || 0) + ' unique / ' + (d.resumes?.fallbackCount || 0) + ' PDFs (' + (d.resumes?.runtimeDirs || 0) + ' runtime JDs)';
    const rsBody = document.getElementById('ops-resumes-tbody');
    if (rsBody) rsBody.innerHTML = (d.resumes?.files || []).map(f => '<tr><td class="mono">' + escapeHtml(f.name) + '</td><td class="mono">' + f.sizeKb + ' KB</td><td class="mono" style="color:var(--accent);">' + escapeHtml(f.sha256) + '</td><td class="mono">' + escapeHtml(timeAgo(f.updatedAt)) + '</td></tr>').join('');
  } catch (e) { console.error('Ops status err:', e); }
}

async function triggerOpsAction(action) {
  const b = document.getElementById('ops-action-banner');
  if (b) b.textContent = 'Running ' + action + '...';
  try {
    const res = await fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }) });
    const d = await res.json();
    if (b) b.textContent = d.ok ? (d.message || 'Completed ' + action) : ('Error: ' + (d.error || 'failed'));
    loadOpsStatus();
  } catch (e) { if (b) b.textContent = 'Error: ' + e.message; }
}

async function testGroundedModelLive() {
  const el = document.getElementById('ops-llm-test-res');
  if (el) el.textContent = 'Testing GroundedModel...';
  try {
    const res = await fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'test-grounded-model' }) });
    const d = await res.json();
    if (el) el.textContent = d.ok && d.result ? ('OK via ' + d.result.modelProvider + ' -> ' + d.result.value + ' (' + d.ms + 'ms)') : ('Result: ' + (d.error || 'none'));
  } catch (e) { if (el) el.textContent = 'Error: ' + e.message; }
}

loadAuditWindow();
loadFieldGaps();
loadOpsStatus();
pollTelemetry();
pollAppliedJobs();
pollHourlyJobs();
pollOvernightErrors();
pollOutreachLeads();
pollInboxLifecycle();

</script>
</body>
</html>`;
}

export function startDashboardServer(port = PORT): http.Server {
  // Never run 90MB SQLite scans on worker startup or unconditionally every 2s:
  // refresh caches only while a dashboard client has recently polled HTTP/SSE.
  let lastDashboardClientAt = 0;
  const cacheTimer = setInterval(() => {
    if (Date.now() - lastDashboardClientAt > 60_000) return;
    try {
      cachedTelemetry = getDashboardTelemetry();
      cachedErrorsData = getOvernightErrorsData();
      cachedHourlyJobsData = getHourlyJobsData();
      cachedAppliedJobsData = getAppliedJobsData();
    } catch {}
  }, 15_000);
  cacheTimer.unref();

  const server = http.createServer((req, res) => {
    lastDashboardClientAt = Date.now();
    const url = new URL(req.url || '/', 'http://localhost');
    if (!isTrustedDashboardRequest({ remoteAddress: req.socket.remoteAddress, host: req.headers.host, origin: req.headers.origin, authorization: req.headers.authorization, method: req.method, path: url.pathname })) {
      res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'Dashboard access denied' }));
      return;
    }

    // POST /api/action
    if (url.pathname === '/api/action' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', async () => {
        try {
          const payload = body ? JSON.parse(body) : {};
          const action = payload.action;
          if (action === 'sync-hourly') {
            syncGitHubActionsPillars().catch(e => console.error('[DASHBOARD] Sync error:', e));
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({ ok: true, action, message: 'Hourly sync triggered successfully' }));
          } else if (action === 'requeue-recoverable') {
            const recoveryResult = executeFullDatabaseRecovery();
            cachedTelemetry = null;
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({ ok: true, action, ...recoveryResult }));
          } else if (action === 'reset-diagnostics') {
            const errLogPath = path.resolve('state/autoapply/portal-review/overnight-errors.jsonl');
            if (fs.existsSync(errLogPath)) {
              fs.writeFileSync(errLogPath, '');
            }
            const errReportPath = path.resolve('state/autoapply/portal-review/overnight-improvement-report.json');
            if (fs.existsSync(errReportPath)) {
              fs.writeFileSync(errReportPath, JSON.stringify({ generatedAt: new Date().toISOString(), topFailureCategories: [], topUnknownQuestions: [], missedButtonStalls: [] }));
            }
            cachedErrorsData = null;
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({ ok: true, action, message: 'Diagnostics log reset' }));
          } else if (action === 'outreach-dry-run' || action === 'outreach-send') {
            const isLive = action === 'outreach-send';
            const limit = Number(payload.limit) || 5;
            const resData = await runOutreachBatch({ dryRun: !isLive, limit });
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({ ok: true, action, ...resData }));
          } else if (action === 'explicit-stop') {
            const flagPath = path.resolve('state/autoapply/portal-review/STOP_AUTOAPPLY.flag');
            const dir = path.dirname(flagPath);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            const stamp = `STOP_REQUESTED_${new Date().toISOString()}`;
            fs.writeFileSync(flagPath, stamp, 'utf8');
            fs.writeFileSync(path.resolve('STOP_AUTOAPPLY.flag'), stamp, 'utf8');

            // Invoke the canonical deep stop script (disables Scheduled Tasks + kills workers/popup trees)
            try {
              execSync('powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/stop-autoapply.ps1 -Silent', { stdio: 'ignore', timeout: 15_000 });
            } catch {}

            cachedTelemetry = null;
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({ ok: true, action, message: 'Explicit stop flag set; daemon stopped' }));
          } else if (action === 'resume-sticky') {
            if (fs.existsSync(path.resolve('STOP_AUTOAPPLY.flag'))) {
              res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: 'Root stop flag remains present' }));
              return;
            }
            const flagPath = path.resolve('state/autoapply/portal-review/STOP_AUTOAPPLY.flag');
            if (fs.existsSync(flagPath)) {
              try { fs.unlinkSync(flagPath); } catch {}
            }

            // Remove stale locks
            const lockFile = path.resolve('state/autoapply/worker.lock');
            if (fs.existsSync(lockFile)) {
              try { fs.unlinkSync(lockFile); } catch {}
            }

            // Spawn immortal supervisor / starter script in detached background
            try {
              spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/start-autoapply.ps1'], { detached: true, stdio: 'ignore' }).unref();
            } catch {}

            cachedTelemetry = null;
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({ ok: true, action, message: 'Sentinel cleared; sticky supervisor resumed' }));
          } else if (action === 'requeue-gh-false-challenge') {
            execFile(process.execPath, ['--import', 'tsx', 'scripts/requeue-greenhouse-false-challenge.ts', '--apply'], { timeout: 25_000 }, (err, stdout, stderr) => {
              cachedTelemetry = null;
              if (err) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: stderr || err.message })); return; }
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: true, action, message: (stdout || '').trim().split(/\r?\n/).pop() || 'Requeued' }));
            });
            return;
          } else if (action === 'pregenerate-resumes') {
            execFile(process.execPath, ['--import', 'tsx', 'scripts/pregenerate-resumes.ts'], { timeout: 120_000 }, (err, stdout, stderr) => {
              if (err) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: stderr || err.message })); return; }
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: true, action, message: 'Regenerated all 10 archetype PDFs & DOCXs' }));
            });
            return;
          } else if (action === 'test-grounded-model') {
            try { (process as any).loadEnvFile?.(); } catch {}
            const t0 = Date.now();
            const cand = loadProfile(path.resolve('state/autoapply/portal-review/candidate.json'));
            const gm = new GroundedModel();
            const result = await gm.resolve(cand, { url: 'https://boards.greenhouse.io/example/jobs/1', country: 'India', question: 'How long would you need to serve before joining our team?', fieldType: 'select', options: ['Immediate (0 days)', '30 days'] }, [{ value: 'Immediate', label: 'Immediate (0 days)' }, { value: '30', label: '30 days' }]);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, ms: Date.now() - t0, result: result ? { value: result.value, canonicalIntent: result.canonicalIntent, modelProvider: result.modelProvider, confidence: result.confidence } : null, diagnostics: gm.diagnostics() }));
          } else if (action === 'start-clean-worker') {
            const flagPath = path.resolve('state/autoapply/portal-review/STOP_AUTOAPPLY.flag');
            if (fs.existsSync(flagPath)) { try { fs.unlinkSync(flagPath); } catch {} }
            spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/start-clean-autoapply.ps1'], { detached: true, stdio: 'ignore' }).unref();
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, action, message: 'Launched scripts/start-clean-autoapply.ps1 in background' }));
          } else {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: `Unknown action: ${action}` }));
          }
        } catch (err: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err?.message || 'Action failed' }));
        }
      });
      return;
    }

    if (url.pathname === '/api/trigger-hourly-sync' && req.method === 'POST') {
      try {
        syncGitHubActionsPillars().catch(e => console.error('[DASHBOARD] Sync error:', e));
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
        });
        res.end(JSON.stringify({ ok: true, triggeredAt: new Date().toISOString() }));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err?.message || 'Sync failed' }));
      }
      return;
    }

    if (url.pathname === '/api/audit-window' && req.method === 'GET') {
      const hrs = Number(url.searchParams.get('hours') || '4');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(buildAuditWindowPayload(hrs)));
      return;
    }

    if (url.pathname === '/api/field-gaps' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(buildFieldGapsPayload()));
      return;
    }

    if (url.pathname === '/api/ops-status' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(buildOpsStatusPayload()));
      return;
    }

    if (url.pathname === '/api/scout-url' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; if (body.length > 10_000) req.destroy(); });
      req.on('end', () => {
        try {
          const parsed = body ? JSON.parse(body) : {};
          const u = new URL(String(parsed.url || '').trim());
          if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || ['localhost', '127.0.0.1'].includes(u.hostname)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'Provide a valid public http(s) job URL' }));
            return;
          }
          execFile(process.execPath, ['--import', 'tsx', 'scripts/scout-form-fields.ts', '--url', u.href], { timeout: 60_000 }, (err, stdout, stderr) => {
            if (err) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: stderr || err.message })); return; }
            const slug = u.href.replace(/[^a-z0-9]+/gi, '_').slice(0, 60);
            const outPath = path.resolve('out/scout-reports', `${slug}.json`);
            let report: any = null;
            if (fs.existsSync(outPath)) { try { report = JSON.parse(fs.readFileSync(outPath, 'utf8')); } catch {} }
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ ok: true, report, output: (stdout || '').trim() }));
          });
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Invalid URL' }));
        }
      });
      return;
    }

    if (url.pathname === '/api/applied-jobs') {
      try {
        const data = cachedAppliedJobsData || getAppliedJobsData();
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'Access-Control-Allow-Origin': '*',
        });
        res.end(JSON.stringify(data));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err?.message || 'Error compiling applied jobs' }));
      }
      return;
    }

    if (url.pathname === '/api/outreach-targets') {
      try {
        const outreachPath = path.resolve('state/autoapply/applied-outreach-targets.json');
        let data = { count: 0, targets: [] };
        if (fs.existsSync(outreachPath)) {
          data = JSON.parse(fs.readFileSync(outreachPath, 'utf8'));
        }
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'Access-Control-Allow-Origin': '*',
        });
        res.end(JSON.stringify(data));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err?.message || 'Error loading outreach targets' }));
      }
      return;
    }

    if (url.pathname === '/api/hourly-jobs') {
      try {
        const data = getHourlyJobsData();
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'Access-Control-Allow-Origin': '*',
        });
        res.end(JSON.stringify(data));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err?.message || 'Error compiling hourly jobs' }));
      }
      return;
    }

    if (url.pathname === '/api/overnight-errors') {
      try {
        const data = getOvernightErrorsData();
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'Access-Control-Allow-Origin': '*',
        });
        res.end(JSON.stringify(data));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err?.message || 'Error compiling overnight report' }));
      }
      return;
    }

    // GEN-442: Outreach Center — serve outreach-leads.json
    if (url.pathname === '/api/outreach-leads') {
      try {
        let leads: any[] = [];
        if (fs.existsSync(OUTREACH_PATH)) {
          try { leads = JSON.parse(fs.readFileSync(OUTREACH_PATH, 'utf8')); } catch {}
        }
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'Access-Control-Allow-Origin': '*',
        });
        res.end(JSON.stringify(Array.isArray(leads) ? leads : []));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err?.message || 'Error reading outreach leads' }));
      }
      return;
    }

    if (url.pathname === '/api/ram-health') {      try {
        const ramHealthPath = path.resolve('state/autoapply/ram-health.json');
        let data: any = {};
        if (fs.existsSync(ramHealthPath)) {
          data = JSON.parse(fs.readFileSync(ramHealthPath, 'utf8'));
        }
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'Access-Control-Allow-Origin': '*',
        });
        res.end(JSON.stringify(data));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err?.message || 'Error reading ram health' }));
      }
      return;
    }

    if (url.pathname === '/api/telemetry/events' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      const send = () => {
        try { res.write(`data: ${JSON.stringify(buildLiveDashboardTelemetrySnapshot())}\n\n`); }
        catch { res.write(`event: unavailable\ndata: {}\n\n`); }
      };
      send();
      const timer = setInterval(send, 5000);
      timer.unref();
      req.on('close', () => clearInterval(timer));
      return;
    }

    if (url.pathname === '/api/telemetry') {
      try {
        const telemetry = getDashboardTelemetry();
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'Access-Control-Allow-Origin': '*',
        });
        res.end(JSON.stringify(telemetry));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err?.message || 'Internal telemetry error' }));
      }
      return;
    }

    if (url.pathname === '/api/inbox-lifecycle') {
      try {
        const events = loadInboxLifecycleEvents();
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'Access-Control-Allow-Origin': '*',
        });
        res.end(JSON.stringify({ events, count: events.length }));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err?.message || 'Error reading inbox lifecycle events' }));
      }
      return;
    }

    // Ticket GEN-462: Shared Semantic Brain Endpoint for extension/ & web UI
    if (url.pathname === '/api/extension-brain') {
      if (req.headers.origin) res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method === 'GET') {
        try {
          const brainData = getExtensionBrainData();
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store, no-cache, must-revalidate',
          });
          res.end(JSON.stringify(brainData));
        } catch (err: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err?.message || 'Error serving extension brain' }));
        }
        return;
      }

      if (req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk; if (body.length > 100_000) req.destroy(); });
        req.on('end', () => {
          try {
            const payload = body ? JSON.parse(body) : {};
            if (Array.isArray(payload.fields) && payload.fields.length <= 200 && typeof payload.jobUrl === 'string') {
              const jobUrl = new URL(payload.jobUrl);
              if (!['http:', 'https:'].includes(jobUrl.protocol) || jobUrl.username || jobUrl.password || payload.fields.some((field: any) => !field || typeof field.label !== 'string' || field.label.length > 1000 || (field.options !== undefined && (!Array.isArray(field.options) || field.options.length > 100 || field.options.some((option: unknown) => typeof option !== 'string' || option.length > 1000))))) throw new Error('Invalid fields or job URL');
              const profile = loadProfile(path.resolve('state/autoapply/portal-review/candidate.json'));
              const answers = resolveDomFieldsForExtensionBrain(payload.fields, '', { profile, jobUrl: jobUrl.href });
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
              res.end(JSON.stringify({ answers }));
            } else if (typeof payload.questionText === 'string' && typeof payload.resolvedValue === 'string' && typeof payload.factKey === 'string' && payload.factKey.trim()) {
              const result = ingestHumanCorrectionFromExtension({ questionLabel: payload.questionText, humanValue: payload.resolvedValue, factKey: payload.factKey });
              res.writeHead(result.recorded ? 200 : 503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
              res.end(JSON.stringify(result));
            } else {
              res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ error: 'Provide fields and jobUrl, or a correction with factKey' }));
            }
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: 'Invalid request or unavailable candidate profile' }));
          }
        });
        return;
      }
    }

    // Ticket GEN-471: Executive Daily Digest Endpoint
    if (url.pathname === '/api/executive-digest') {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      generateDailyExecutiveDigest()
        .then((digest) => {
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store, no-cache, must-revalidate',
          });
          res.end(JSON.stringify(digest));
        })
        .catch((err: any) => {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err?.message || 'Error generating executive digest' }));
        });
      return;
    }

    if (url.pathname === '/' || url.pathname === '/index.html') {
      const telemetry = getDashboardTelemetry();
      const errors = getOvernightErrorsData();
      const hourly = getHourlyJobsData();
      const applied = getAppliedJobsData();
      const html = renderDashboardHtml(telemetry, errors, hourly, applied);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      res.end(html);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  });

  server.on('close', () => {
    clearInterval(cacheTimer);
  });

  server.on('error', (err: any) => {
    if (err?.code === 'EADDRINUSE') {
      console.log(`[DASHBOARD] Port ${port} is already in use; dashboard is active.`);
    } else {
      console.error('[DASHBOARD] Server error:', err);
    }
  });

  server.listen(port, '127.0.0.1', () => {
    console.log(`[DASHBOARD] Auto-Apply Operations Dashboard listening on http://localhost:${port} and http://127.0.0.1:${port}`);
  });

  return server;
}

if (process.argv[1] && (process.argv[1].endsWith('dashboard-server.ts') || process.argv[1].endsWith('dashboard-server.js'))) {
  startDashboardServer(PORT);
}
