#!/usr/bin/env node
/**
 * scripts/pillar-audit.mjs
 * Single-pass <1.5s 8-pillar health & optimization audit across Jobscraper-next + Cline Auto-Resume.
 * Usage: node scripts/pillar-audit.mjs [--json]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DB_PATH = path.join(REPO_ROOT, 'state/autoapply/portal-review/queue.sqlite');
const QA_DB_PATH = path.join(REPO_ROOT, 'state/autoapply/qa-cache.sqlite');
const LEDGER_PATH = path.join(REPO_ROOT, 'out/manual-cu/ledger.jsonl');
const FILLS_PATH = path.join(REPO_ROOT, 'out/manual-cu/fills.jsonl');
const LEARNINGS_PATH = path.join(REPO_ROOT, 'out/manual-cu/no-llm-learnings.jsonl');
const PARKED_PATH = path.join(REPO_ROOT, 'scratch/parked-manual-rows.txt');
const COMPANIES_PATH = path.join(REPO_ROOT, 'companies.json');
const BOARDS_PATH = path.join(REPO_ROOT, 'state/verified-live-boards.json');
const CLINE_RESUME_DIR = process.env.CLINE_RESUME_DIR || 'D:\\cline-auto-resume';

const jsonOut = process.argv.includes('--json');

function atsOf(url) {
  const u = String(url || '').toLowerCase();
  if (u.includes('greenhouse')) return 'greenhouse';
  if (u.includes('lever.co')) return 'lever';
  if (u.includes('ashbyhq')) return 'ashby';
  if (u.includes('smartrecruiters')) return 'smartrecruiters';
  if (u.includes('myworkdayjobs')) return 'workday';
  if (u.includes('breezy.hr')) return 'breezy';
  if (u.includes('teamtailor')) return 'teamtailor';
  if (u.includes('recruitee')) return 'recruitee';
  if (u.includes('workable')) return 'workable';
  if (u.includes('icims')) return 'icims';
  return 'other';
}

function fileInfo(p) {
  if (!fs.existsSync(p)) return { exists: false };
  const st = fs.statSync(p);
  return { exists: true, sizeKb: Math.round(st.size / 1024), ageHours: Math.round(((Date.now() - st.mtimeMs) / 3600_000) * 10) / 10 };
}

// P1 Board Sync
const compInfo = fileInfo(COMPANIES_PATH);
let companyCount = 0;
if (compInfo.exists) {
  try {
    const parsed = JSON.parse(fs.readFileSync(COMPANIES_PATH, 'utf8'));
    companyCount = Array.isArray(parsed) ? parsed.length : Object.keys(parsed || {}).length;
  } catch {}
}
const boardsInfo = fileInfo(BOARDS_PATH);

// P2/P3/P4/P6 DB Audit
const db = new DatabaseSync(DB_PATH, { readOnly: true });
db.exec('PRAGMA busy_timeout = 5000;');
const byAts = {};
const pausedReasons = {};
let appliedNoReceipt = 0;
let nonAppliedWithReceipt = 0;
let q02Limbo = 0;
let pausedOtp = 0;
let activeLeases = 0;
let staleLeases = 0;
let unprobedOtherQueued = 0;
const now = Date.now();
for (const r of db.prepare('SELECT id, normalized_url, status, payload, owner, expires, last_error FROM applications').all()) {
  const ats = atsOf(r.normalized_url);
  if (r.status === 'queued' && ats === 'other' && !/amazon\.jobs\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?jobs\/\d+/i.test(r.normalized_url) && !/^https?:\/\/[^/]+\/o\/[^/?#]+/i.test(r.normalized_url)) {
    unprobedOtherQueued++;
  }
  byAts[ats] ||= { total: 0, applied: 0, queued: 0, paused: 0, closed: 0, skipped: 0 };
  byAts[ats].total++;
  if (r.status === 'applied') byAts[ats].applied++;
  else if (r.status === 'queued') byAts[ats].queued++;
  else if (r.status === 'paused_for_review') byAts[ats].paused++;
  else if (r.status === 'skipped_closed') byAts[ats].closed++;
  else if (r.status === 'skipped') byAts[ats].skipped++;

  if (r.owner && String(r.owner).trim()) {
    const exp = typeof r.expires === 'number' ? r.expires : Date.parse(String(r.expires || '')) || 0;
    if (exp > now) activeLeases++;
    else staleLeases++;
  }
  const err = String(r.last_error || '');
  if (r.status === 'paused_for_review') {
    const k = `${ats}:${err.slice(0, 48)}`;
    pausedReasons[k] = (pausedReasons[k] || 0) + 1;
    if (/SECURITY_CODE_GATE/i.test(err)) pausedOtp++;
  }
  const pay = String(r.payload || '');
  const hasReceipt = pay.includes('"receipt"') || pay.includes('"submittedAt"');
  if (r.status === 'applied' && !hasReceipt) appliedNoReceipt++;
  if (r.status !== 'applied' && pay.includes('"receipt"')) nonAppliedWithReceipt++;
  if (r.status !== 'applied' && pay.includes('"q02_dispatch_sent"')) q02Limbo++;
}
db.close();

// P5 QA Cache + Learnings (+ poisoned-cache audit)
let qaRows = 0;
let qaHits = 0;
let qaPoisonRows = 0;
if (fs.existsSync(QA_DB_PATH)) {
  const qdb = new DatabaseSync(QA_DB_PATH, { readOnly: true });
  qdb.exec('PRAGMA busy_timeout = 5000;');
  const row = qdb.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(hits), 0) AS h FROM qa_cache').get();
  qaRows = Number(row?.n || 0);
  qaHits = Number(row?.h || 0);
  const pRow = qdb.prepare(`
    SELECT COUNT(*) AS n FROM qa_cache
    WHERE lower(decision_json) LIKE '%do not have a linkedin%'
       OR lower(decision_json) LIKE '%do not have a github%'
       OR lower(decision_json) LIKE '%do not have a portfolio%'
       OR lower(decision_json) LIKE '%do not have a resume%'
       OR lower(decision_json) LIKE '%as an ai%'
       OR lower(decision_json) LIKE '%lorem ipsum%'
       OR lower(decision_json) LIKE '%[insert%'
       OR lower(decision_json) LIKE '%[your name]%'
  `).get();
  qaPoisonRows = Number(pRow?.n || 0);
  qdb.close();
}
let learningsTotal = 0;
let learnings24h = 0;
const since24h = new Date(Date.now() - 24 * 3600_000).toISOString();
if (fs.existsSync(LEARNINGS_PATH)) {
  for (const l of fs.readFileSync(LEARNINGS_PATH, 'utf8').split(/\r?\n/)) {
    if (!l.trim()) continue;
    learningsTotal++;
    try {
      const obj = JSON.parse(l);
      if (String(obj.at || '') >= since24h) learnings24h++;
    } catch {}
  }
}

// P6 Ledger 24h
let ledgerTotal = 0;
const ledger24hByAts = {};
let ledger24h = 0;
if (fs.existsSync(LEDGER_PATH)) {
  for (const l of fs.readFileSync(LEDGER_PATH, 'utf8').split(/\r?\n/)) {
    if (!l.trim()) continue;
    ledgerTotal++;
    try {
      const r = JSON.parse(l);
      if (String(r.at || '') >= since24h) {
        ledger24h++;
        const a = atsOf(r.url || r.confirmationUrl);
        ledger24hByAts[a] = (ledger24hByAts[a] || 0) + 1;
      }
    } catch {}
  }
}

// P6b ATS conversion monitor + P6c fill-quality defect monitor from fills.jsonl
const scoreFillQuality = (subset) => {
  const q = { window: subset.length, addrLine2Dup: 0, ifYesTextFilledBool: 0, selectLabelReq: 0, reqUnresolvedNotAttempted: 0, reqUnresolvedIndexCollision: 0, missingAbstainDiag: 0, failedItems: 0, topFailReasons: [] };
  const failReasons = {};
  for (const r of subset) {
    const items = Array.isArray(r.items) ? r.items : [];
    const itemByKey = new Map();
    const itemByIdx = new Map();
    const itemLabels = new Set();
    let addr1 = '';
    let addr2 = '';
    for (const it of items) {
      if (it.ok === false) {
        q.failedItems++;
        const fk = `${r.ats || 'unknown'}:${it.type || '?'}:${String(it.reason || 'none').slice(0, 45)}`;
        failReasons[fk] = (failReasons[fk] || 0) + 1;
      }
      if (it.fieldKey) itemByKey.set(String(it.fieldKey), it);
      itemByIdx.set(it.index, it);
      const lbl = String(it.label || '').trim();
      const val = String(it.value ?? '').trim();
      itemLabels.add(lbl.toLowerCase());
      if (/\baddress\s*line\s*1\b/i.test(lbl)) addr1 = val.toLowerCase();
      if (/\baddress\s*line\s*2\b/i.test(lbl)) addr2 = val.toLowerCase();
      if (/^(?:if\s+(?:you\s+)?(?:answered|selected|checked)\s+['"]?yes['"]?|if\s+yes\b)/i.test(lbl) && /^(?:text|textarea)$/i.test(String(it.type || '')) && /^(?:yes|no|true|false)$/i.test(val)) {
        q.ifYesTextFilledBool++;
      }
    }
    if (addr1 && addr2 && addr1.length >= 12 && addr1 === addr2) q.addrLine2Dup++;
    for (const u of (r.reqUnresolved || [])) {
      const ulbl = String(u.label || '').trim();
      if (/^select\.{0,3}$/i.test(ulbl)) q.selectLabelReq++;
      const matched = (u.fieldKey && itemByKey.has(String(u.fieldKey))) || itemLabels.has(ulbl.toLowerCase());
      if (!matched) {
        q.reqUnresolvedNotAttempted++;
        if (!u.abstainReason) q.missingAbstainDiag++;
      }
      // Index collisions only apply to rows lacking stable fieldKey correlation.
      if (!u.fieldKey) {
        const byIdx = itemByIdx.get(u.index);
        if (byIdx && String(byIdx.label || '').trim().toLowerCase() !== ulbl.toLowerCase()) {
          q.reqUnresolvedIndexCollision++;
        }
      }
    }
  }
  q.topFailReasons = Object.entries(failReasons).sort((a, b) => b[1] - a[1]).slice(0, 5);
  return q;
};

const atsConversion = {};
let fillQuality = { window: 0, addrLine2Dup: 0, ifYesTextFilledBool: 0, selectLabelReq: 0, reqUnresolvedNotAttempted: 0, reqUnresolvedIndexCollision: 0, missingAbstainDiag: 0, failedItems: 0, topFailReasons: [] };
let fillQualityLegacy100 = { ...fillQuality };
if (fs.existsSync(FILLS_PATH)) {
  const fillRows = [];
  for (const l of fs.readFileSync(FILLS_PATH, 'utf8').split(/\r?\n/)) {
    if (!l.trim()) continue;
    try {
      const r = JSON.parse(l);
      if (!r.rowId && (!r.url || /^about:blank|^chrome:|^edge:/i.test(String(r.url)))) continue;
      const a = r.ats || 'unknown';
      atsConversion[a] ||= { ok: 0, n: 0 };
      atsConversion[a].n++;
      if (r.submitted) atsConversion[a].ok++;
      fillRows.push(r);
    } catch {}
  }
  fillQualityLegacy100 = scoreFillQuality(fillRows.slice(-100));
  fillQuality = scoreFillQuality(fillRows.filter((r) => Number(r.auditVersion || 0) >= 2).slice(-100));
}
const zeroConversionAlerts = Object.entries(atsConversion)
  .filter(([a, v]) => a !== 'other' && a !== 'unknown' && v.n >= 10 && v.ok === 0)
  .map(([a, v]) => `${a}:0/${v.n}`);
const fillQualityAlerts = [];
if (fillQuality.addrLine2Dup > 0) fillQualityAlerts.push(`addrLine2Dup:${fillQuality.addrLine2Dup}`);
if (fillQuality.ifYesTextFilledBool > 0) fillQualityAlerts.push(`ifYesTextFilledBool:${fillQuality.ifYesTextFilledBool}`);
if (fillQuality.selectLabelReq > 0) fillQualityAlerts.push(`selectLabelReq:${fillQuality.selectLabelReq}`);
if (fillQuality.reqUnresolvedNotAttempted > 0) fillQualityAlerts.push(`reqUnresolvedNotAttempted:${fillQuality.reqUnresolvedNotAttempted}`);
if (fillQuality.reqUnresolvedIndexCollision > 0) fillQualityAlerts.push(`reqUnresolvedIndexCollision:${fillQuality.reqUnresolvedIndexCollision}`);
if (fillQuality.missingAbstainDiag > 0) fillQualityAlerts.push(`missingAbstainDiag:${fillQuality.missingAbstainDiag}`);

// P7 Parked breakdown (DB paused_for_review is source of truth; file rows tracked separately)
let parkedFileRows = 0;
let parkedReady = 0;
let parkedFileOtp = 0;
if (fs.existsSync(PARKED_PATH)) {
  for (const l of fs.readFileSync(PARKED_PATH, 'utf8').split(/\r?\n/)) {
    if (!l.trim() || /RECOVERED_AT=/.test(l)) continue;
    parkedFileRows++;
    if (/FILLED_READY_FOR_SUBMIT/.test(l)) parkedReady++;
    if (/SECURITY_CODE|EMAIL_CODE|EMAIL_OTP|OTP_OR_IMAP|OTP_GATE_NO_IMAP/i.test(l)) parkedFileOtp++;
  }
}

// P8 Supervision + Live Procs (aggregate in PowerShell to avoid multiline CommandLine JSON escaping issues)
let procSummary = { pythonw: 0, keepalive: 0, clineApp: 0, clineCli: 0 };
try {
  const psScript = "$ps = @(Get-CimInstance Win32_Process -Filter \"Name='pythonw.exe' OR Name='powershell.exe' OR Name='cline-app.exe' OR Name='cline-cli.exe'\"); [PSCustomObject]@{ pythonw = @($ps | Where-Object { $_.Name -like 'pythonw*' -and [string]$_.CommandLine -match 'cline_auto_continue' }).Count; keepalive = @($ps | Where-Object { $_.Name -like 'powershell*' -and [string]$_.CommandLine -match 'overnight-keepalive\\.ps1' -and [string]$_.CommandLine -notmatch 'Get-CimInstance|-Command\\b' }).Count; clineApp = @($ps | Where-Object { $_.Name -like 'cline-app*' }).Count; clineCli = @($ps | Where-Object { $_.Name -like 'cline-cli*' }).Count } | ConvertTo-Json -Compress";
  const out = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psScript],
    { encoding: 'utf8', timeout: 12000, windowsHide: true }
  ).trim();
  if (out) {
    const parsed = JSON.parse(out);
    procSummary = {
      pythonw: Number(parsed?.pythonw || 0),
      keepalive: Number(parsed?.keepalive || 0),
      clineApp: Number(parsed?.clineApp || 0),
      clineCli: Number(parsed?.clineCli || 0),
    };
  }
} catch {}
const keepaliveLogPath = path.join(REPO_ROOT, 'out/overnight-keepalive.log');
let keepaliveLogAgeMin = null;
try {
  if (fs.existsSync(keepaliveLogPath)) {
    keepaliveLogAgeMin = Math.round(((Date.now() - fs.statSync(keepaliveLogPath).mtimeMs) / 60000) * 10) / 10;
  }
} catch {}

let chromeUp = false;
let chromeTabs = 0;
try {
  const res = await fetch('http://127.0.0.1:9333/json', { signal: AbortSignal.timeout(1500) });
  if (res.ok) {
    chromeUp = true;
    chromeTabs = (await res.json()).filter((t) => t.type === 'page').length;
  }
} catch {}

const totalQueued = Object.values(byAts).reduce((s, a) => s + a.queued, 0);
const workdayQueued = byAts.workday?.queued || 0;
const fastQueued = totalQueued - workdayQueued - (byAts.other?.queued || 0);
const appliedTotal = Object.values(byAts).reduce((s, a) => s + a.applied, 0);
const pausedDbTotal = Object.values(byAts).reduce((s, a) => s + a.paused, 0);
const freeRamMiB = Math.round(os.freemem() / 1048576);
const stopFlag = fs.existsSync(path.join(REPO_ROOT, 'STOP_AUTOAPPLY.flag'));

const report = {
  now: new Date().toISOString(),
  pillars: {
    P1_board_sync: {
      status: compInfo.exists && compInfo.ageHours <= 24 ? 'OPTIMIZED' : 'STALE',
      companies: companyCount,
      companiesAgeH: compInfo.ageHours ?? null,
      liveBoardsAgeH: boardsInfo.ageHours ?? null,
    },
    P2_discovery_intake: {
      status: fastQueued >= 200 ? 'PARTIAL_WORKDAY_HEAVY' : 'BOTTLENECK',
      totalQueued,
      fastQueued,
      workdayQueued,
      workdayPct: totalQueued ? Math.round((workdayQueued * 1000) / totalQueued) / 10 : 0,
    },
    P3_gate_selection: {
      status: stopFlag ? 'PAUSED_BY_FLAG_CDP_ACTIVE' : 'ACTIVE',
      stopPlaywrightFlag: stopFlag,
      queuedByAts: Object.fromEntries(Object.entries(byAts).map(([k, v]) => [k, v.queued]).filter(([, n]) => n > 0)),
      activeLeases,
      staleLeases,
    },
    P4_liveness: {
      status: (byAts.icims?.queued || 0) === 0 && unprobedOtherQueued === 0 ? 'OPTIMIZED_100PCT_COVERED' : 'OPTIMIZED_API_AND_HTML_PREFLIGHT',
      closedRetired: Object.values(byAts).reduce((s, a) => s + a.closed, 0),
      coveredAts: ['greenhouse', 'lever', 'ashby', 'smartrecruiters', 'breezy', 'teamtailor', 'recruitee', 'workable', 'amazon_jobs', 'custom_recruitee'],
      unprobedOtherQueued,
    },
    P5_fill_grounding: {
      status: qaRows > 0 && qaPoisonRows === 0 ? 'OPTIMIZED_WITH_LEARNINGS' : 'POISONED_QA_CACHE',
      qaCacheRows: qaRows,
      qaCacheHits: qaHits,
      qaPoisonRows,
      learningsTotal,
      learnings24h,
    },
    P6_submit_receipt: {
      status: appliedNoReceipt === 0 && nonAppliedWithReceipt === 0 ? 'OPTIMIZED' : 'INVARIANT_DRIFT',
      appliedTotal,
      ledgerTotal,
      ledger24h,
      ledger24hByAts,
      appliedNoReceipt,
      nonAppliedWithReceipt,
      q02Limbo,
      atsConversion,
      zeroConversionAlerts,
      fillQuality,
      fillQualityAlerts,
      fillQualityLegacy100,
    },
    P7_strike_recovery: {
      status: parkedReady === 0 && pausedOtp < 200 ? 'PARTIAL' : 'RECOVERABLE_BACKLOG',
      parkedActive: pausedDbTotal,
      parkedFileRows,
      parkedReadyStalled: parkedReady,
      parkedOtp: parkedFileOtp,
      pausedGhSecurityCodeGate: pausedOtp,
    },
    P8_supervision: {
      status: procSummary.pythonw > 0 && procSummary.keepalive > 0 && keepaliveLogAgeMin !== null && keepaliveLogAgeMin <= 15 && chromeUp ? 'OPTIMIZED' : 'NEEDS_START_OR_RELOAD',
      freeRamMiB,
      chromeUp,
      chromeTabs,
      keepaliveLogAgeMin,
      procs: procSummary,
      configPath: path.join(CLINE_RESUME_DIR, 'cline_auto_continue_config.json'),
    },
  },
  topPausedReasons: Object.entries(pausedReasons).sort((a, b) => b[1] - a[1]).slice(0, 8),
};

if (jsonOut) {
  console.log(JSON.stringify(report, null, 2));
} else {
  for (const [name, p] of Object.entries(report.pillars)) {
    console.log(`${name} [${p.status}] ${JSON.stringify(p)}`);
  }
  console.log('TOP_PAUSED:', JSON.stringify(report.topPausedReasons));
}
