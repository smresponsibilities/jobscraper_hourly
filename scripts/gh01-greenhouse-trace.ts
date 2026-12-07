// scripts/gh01-greenhouse-trace.ts
// GH-01: find the first Greenhouse loss â€” read-only snapshot analysis.
// Replays the gate's admission filters (loadCandidates order) over the queue
// snapshot, then HTTP-only liveness for the first rows that survive admission.
// No browser, no queue writes, no submissions. Full URLs are never printed
// (host + requisition id only).
// Run: node --import tsx scripts/gh01-greenhouse-trace.ts
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { checkJobUrlLiveness } from '../src/autoapply/guardrails/liveness-sweeper.js';

const STATE_DIR = path.resolve('state/autoapply/portal-review');
const DB_PATH = path.join(STATE_DIR, 'queue.sqlite');
const HOST_HEALTH_PATH = path.join(STATE_DIR, 'host-health.json');

function detectAts(url: string): string {
  if (/greenhouse\.io|gh_jid=/i.test(url)) return 'greenhouse';
  if (/ashbyhq\.com/i.test(url)) return 'ashby';
  if (/lever\.co|workable\.com/i.test(url)) return 'lever';
  if (/breezy\.hr/i.test(url)) return 'breezy';
  if (/myworkdayjobs\.com|myworkdaysite\.com/i.test(url)) return 'workday';
  if (/smartrecruiters\.com|smartr\.me/i.test(url)) return 'smartrecruiters';
  return 'other';
}

function loadQuarantinedHosts(): Set<string> {
  const blocked = new Set<string>();
  try {
    if (!fs.existsSync(HOST_HEALTH_PATH)) return blocked;
    const health = JSON.parse(fs.readFileSync(HOST_HEALTH_PATH, 'utf8')) as Record<string, { consecutiveChallenges?: number }>;
    for (const [key, value] of Object.entries(health)) {
      if ((value?.consecutiveChallenges ?? 0) >= 3) blocked.add(String(key).toLowerCase());
    }
  } catch { /* unreadable health: no quarantine attribution */ }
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
  } catch { return false; }
  return false;
}

function redact(url: string): { host: string; requisition: string } {
  try {
    const u = new URL(url);
    const ghJid = u.searchParams.get('gh_jid') || u.pathname.split('/').filter(Boolean).pop() || '';
    return { host: u.hostname.toLowerCase(), requisition: String(ghJid).slice(0, 24) };
  } catch {
    return { host: 'unparseable', requisition: '' };
  }
}

async function main(): Promise<void> {
  const blocked = loadQuarantinedHosts();
  const handedOff = new Set<string>();
  const sessionsRoot = path.resolve('out/prove-100-sessions');
  try {
    if (fs.existsSync(sessionsRoot)) {
      for (const dir of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
        if (!dir.isDirectory()) continue;
        if (fs.existsSync(path.join(sessionsRoot, dir.name, 'HANDHELD-OUTCOME.json')) || fs.existsSync(path.join(sessionsRoot, dir.name, 'HANDHOLD-ME.json'))) handedOff.add(dir.name);
      }
    }
  } catch { /* best-effort */ }

  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  const rows: Array<Record<string, unknown>> = [];
  const perRule: Record<string, number> = {};
  const bump = (rule: string) => { perRule[rule] = (perRule[rule] || 0) + 1; };
  let scanned = 0;
  let probed = 0;
  try {
    const all = db.prepare("SELECT id, normalized_url, status, payload FROM applications").all() as Array<{ id: string; normalized_url: string; status: string; payload: string }>;
    for (const row of all) {
      let payload: any = {};
      try { payload = JSON.parse(row.payload); } catch { continue; }
      const url = String(payload.jobUrl || row.normalized_url || '');
      const ats = detectAts(url);
      if (ats !== 'greenhouse') continue;
      scanned++;
      const red = redact(url);
      const base = { id: row.id, host: red.host, requisition: red.requisition, company: String(payload.company || ''), title: String(payload.title || '').slice(0, 60), queueStatus: row.status, source: 'snapshot' };
      // The gate's SQL is the first filter: only queued / paused_for_review rows
      // are candidates. Terminal rows (applied/skipped/failed) are never selected.
      if (row.status !== 'queued' && row.status !== 'paused_for_review') {
        rows.push({ ...base, firstExclusion: `queue_status:${row.status}` });
        bump(`queue_status:${row.status}`);
        continue;
      }
      if (!url || !/^https?:\/\//i.test(url)) { rows.push({ ...base, firstExclusion: 'missing_or_invalid_url' }); bump('missing_or_invalid_url'); continue; }
      if (/amazon\.com|amzn\.jobs|amazonjobs|amazon\.jobs/i.test(url)) { rows.push({ ...base, firstExclusion: 'excluded_employer' }); bump('excluded_employer'); continue; }
      if (hostIsQuarantined(url, blocked)) { rows.push({ ...base, firstExclusion: 'captcha_quarantined_host' }); bump('captcha_quarantined_host'); continue; }
      if (row.status === 'paused_for_review') {
        const reason = String(payload.reason || payload.error || '');
        const submissionAttempted = payload.submissionAttempted === true || /clicked|dispatched/.test(String(payload.submission?.phase || ''));
        if (submissionAttempted) { rows.push({ ...base, firstExclusion: 'prior_submission_attempted' }); bump('prior_submission_attempted'); continue; }
        if (/captcha|challenge|cloudflare|login|sign.?in|password|verification|mailbox|otp|submit clicked|no receipt|reconcile|ambiguous/i.test(reason)) {
          rows.push({ ...base, firstExclusion: `prior_blocker:${String(reason).slice(0, 60)}` });
          bump('prior_blocker_class');
          continue;
        }
      }
      if (handedOff.has(row.id.replace(/[^a-z0-9_-]/gi, '_'))) { rows.push({ ...base, firstExclusion: 'drain_owned_handed_off' }); bump('drain_owned_handed_off'); continue; }
      let liveness: unknown = 'not_probed';
      if (probed < 12) {
        probed++;
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 8_000);
          liveness = await checkJobUrlLiveness('greenhouse', url, { signal: controller.signal, timeoutMs: 7_000 }).finally(() => clearTimeout(timer));
        } catch (err) {
          liveness = { live: null, error: err instanceof Error ? err.message : String(err) };
        }
      } else {
        liveness = 'not_probed_probe_cap_12';
      }
      rows.push({ ...base, firstExclusion: null, liveness });
      bump('admitted');
    }
  } finally {
    db.close();
  }
  const admitted = rows.filter(r => r.firstExclusion === null);
  const admittedRows = admitted.slice(0, 20);
  const outJson = JSON.stringify({ scanned, totalRows: rows.length, perRule, admitted: admitted.length, admittedRows }, null, 2);
  fs.writeFileSync(path.resolve('out/workhorse-gh01.json'), outJson, 'utf8');
  console.log('[GH01] wrote out/workhorse-gh01.json');
}

main().catch(err => { console.error('[GH01] fatal:', err instanceof Error ? err.stack : String(err)); process.exit(1); });
