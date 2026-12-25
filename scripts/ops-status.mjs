#!/usr/bin/env node
/**
 * scripts/ops-status.mjs
 * Single-pass <1.5s read-only operational snapshot covering:
 * Goal, Ledger wins/dups, SQLite queue + active leases, live Cline sessions,
 * auto-resume log summary, Chrome CDP 9333 tabs, flags, and free RAM.
 * Optional `--match <substr>` searches queued/paused rows without temp scripts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { buildQaDocumentation } from './document-qa.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const QUEUE_DB = path.join(REPO_ROOT, 'state/autoapply/portal-review/queue.sqlite');
const LEDGER_PATH = path.join(REPO_ROOT, 'out/manual-cu/ledger.jsonl');
const GOAL_PATH = path.join(REPO_ROOT, 'out/goal-campaign.json');
const CLINE_RESUME_DIR = process.env.CLINE_RESUME_DIR || 'D:\\cline-auto-resume';
const CLINE_DATA_DIR = path.join(os.homedir(), '.cline', 'data');

const args = process.argv.slice(2);
const argVal = (flag, def = '') => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def;
};

const sinceHours = Number(argVal('--hours', '12')) || 12;
const sinceIso = argVal('--since', '') || new Date(Date.now() - sinceHours * 3600_000).toISOString();
const matchTerm = argVal('--match', '').trim().toLowerCase();
const cdpPort = Number(argVal('--port', '9333')) || 9333;
const showFills = args.includes('--fills');
const showQa = args.includes('--qa');
const showQaDoc = args.includes('--qa-doc');
const FILLS_AUDIT_PATH = path.join(REPO_ROOT, 'out/manual-cu/fills.jsonl');
const QA_WRITES_PATH = path.join(REPO_ROOT, 'out/manual-cu/qa-cache-writes.jsonl');
const QA_CACHE_DB = path.join(REPO_ROOT, 'state/autoapply/qa-cache.sqlite');

function inferAts(url, payload) {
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
  return String(payload?.ats || 'other');
}

export function readQueueSummary({ dbPath = QUEUE_DB, matchTerm: term = matchTerm } = {}) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 5000;');
  try {
    const statusCounts = {};
    for (const r of db.prepare('SELECT status, COUNT(*) AS n FROM applications GROUP BY status').all()) {
      statusCounts[r.status] = Number(r.n);
    }
    const queuedByAts = {};
    const otherIds = [];
    for (const r of db.prepare("SELECT id, normalized_url FROM applications WHERE status = 'queued'").all()) {
      const ats = inferAts(r.normalized_url, null);
      if (ats === 'other') otherIds.push(r.id);
      else queuedByAts[ats] = (queuedByAts[ats] || 0) + 1;
    }
    if (otherIds.length) {
      const otherStmt = db.prepare("SELECT normalized_url, CASE WHEN json_valid(payload) THEN json_extract(payload, '$.ats') END AS payloadAts FROM applications WHERE id = ?");
      for (const id of otherIds) {
        const row = otherStmt.get(id);
        const ats = inferAts(row?.normalized_url, { ats: row?.payloadAts });
        queuedByAts[ats] = (queuedByAts[ats] || 0) + 1;
      }
    }
    const leases = [];
    const now = Date.now();
    for (const r of db.prepare("SELECT id, status, owner, expires FROM applications WHERE owner IS NOT NULL AND trim(owner) != ''").all()) {
      const expMs = typeof r.expires === 'number' ? r.expires : Date.parse(String(r.expires || '')) || 0;
      leases.push({ id: r.id, status: r.status, owner: r.owner, live: expMs > now });
    }
    const matched = [];
    const needle = String(term || '').trim().toLowerCase();
    if (needle) {
      const seenIds = new Set();
      const hitIds = [];
      for (const r of db.prepare("SELECT id, normalized_url, status FROM applications WHERE status >= ''").all()) {
        if (String(r.id || '').toLowerCase().includes(needle) || String(r.normalized_url || '').toLowerCase().includes(needle)) {
          seenIds.add(r.id);
          hitIds.push(r.id);
          if (hitIds.length >= 20) break;
        }
      }
      const detailStmt = db.prepare(`
        SELECT id, normalized_url, status, last_error,
          CASE WHEN json_valid(payload) THEN json_extract(payload, '$.company') END AS company,
          CASE WHEN json_valid(payload) THEN json_extract(payload, '$.title') END AS title,
          CASE WHEN json_valid(payload) THEN json_extract(payload, '$.reasonCode') END AS reasonCode,
          CASE WHEN json_valid(payload) THEN json_extract(payload, '$.ats') END AS payloadAts
        FROM applications WHERE id = ?
      `);
      for (const id of hitIds) {
        const r = detailStmt.get(id);
        if (!r) continue;
        matched.push({
          id: r.id,
          status: r.status,
          ats: inferAts(r.normalized_url, { ats: r.payloadAts }),
          company: r.company || '',
          title: r.title || '',
          url: r.normalized_url,
          last_error: r.last_error || r.reasonCode || '',
        });
      }
      if (matched.length < 20) {
        const deepRows = db.prepare(`
          SELECT id, normalized_url, status, last_error,
            CASE WHEN json_valid(payload) THEN json_extract(payload, '$.company') END AS company,
            CASE WHEN json_valid(payload) THEN json_extract(payload, '$.title') END AS title,
            CASE WHEN json_valid(payload) THEN json_extract(payload, '$.reasonCode') END AS reasonCode,
            CASE WHEN json_valid(payload) THEN json_extract(payload, '$.ats') END AS payloadAts
          FROM applications
          WHERE status IN ('queued', 'applying', 'paused_for_review', 'applied')
            AND json_valid(payload)
            AND (
              instr(lower(coalesce(json_extract(payload, '$.company'), '')), ?) > 0
              OR instr(lower(coalesce(json_extract(payload, '$.title'), '')), ?) > 0
            )
          LIMIT ?
        `).all(needle, needle, 20 - matched.length);
        for (const r of deepRows) {
          if (seenIds.has(r.id)) continue;
          seenIds.add(r.id);
          matched.push({
            id: r.id,
            status: r.status,
            ats: inferAts(r.normalized_url, { ats: r.payloadAts }),
            company: r.company || '',
            title: r.title || '',
            url: r.normalized_url,
            last_error: r.last_error || r.reasonCode || '',
          });
        }
      }
    }
    return { statusCounts, queuedByAts, leases, matched };
  } finally {
    db.close();
  }
}

function readLedgerSummary() {
  if (!fs.existsSync(LEDGER_PATH)) return { total: 0, sinceCount: 0, byMethod: {}, dups: 0, latest: [] };
  const rows = [];
  for (const line of fs.readFileSync(LEDGER_PATH, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch {}
  }
  const recent = rows.filter((r) => String(r.at || '') >= sinceIso);
  const byMethod = {};
  const byHost = {};
  const seenIds = new Set();
  let dupIds = 0;
  for (const r of recent) {
    const m = r.method || 'unknown';
    byMethod[m] = (byMethod[m] || 0) + 1;
    let host = 'other';
    const u = String(r.url || r.confirmationUrl || '').toLowerCase();
    if (u.includes('greenhouse')) host = 'greenhouse';
    else if (u.includes('lever')) host = 'lever';
    else if (u.includes('ashby')) host = 'ashby';
    else if (u.includes('smartrecruiters')) host = 'smartrecruiters';
    else if (u.includes('breezy')) host = 'breezy';
    else if (u.includes('workday')) host = 'workday';
    byHost[host] = (byHost[host] || 0) + 1;
    if (r.id) {
      if (seenIds.has(r.id)) dupIds++;
      seenIds.add(r.id);
    }
  }
  return {
    total: rows.length,
    sinceCount: recent.length,
    byMethod,
    byAts: byHost,
    dupIds,
    latest: recent.slice(-5).map((r) => ({ at: r.at, id: r.id, company: r.company, title: r.title, method: r.method })),
  };
}

function readClineSessions() {
  const sdb = path.join(CLINE_DATA_DIR, 'db', 'sessions.db');
  if (!fs.existsSync(sdb)) return [];
  const db = new DatabaseSync(sdb, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 2000;');
  try {
    return db.prepare(
      `SELECT session_id, source, pid, status, workspace_root, team_name, is_subagent, started_at, updated_at
       FROM sessions
       WHERE status = 'running' OR updated_at >= ?
       ORDER BY updated_at DESC LIMIT 12`
    ).all(sinceIso);
  } finally {
    db.close();
  }
}

function readWatcherSummary() {
  const slotsPath = path.join(CLINE_RESUME_DIR, '.concurrent_llm_slots.json');
  const logPath = path.join(CLINE_RESUME_DIR, 'cline_auto_continue.log');
  let slots = {};
  try {
    if (fs.existsSync(slotsPath)) slots = JSON.parse(fs.readFileSync(slotsPath, 'utf8'));
  } catch {}
  const stats = { headlessStarts: 0, headlessDone: 0, timeouts900: 0, rate429: 0, monitorErrors: 0, netWaits: 0, ramWaits: 0, uiSends: 0, sendFails: 0, lastLines: [] };
  if (fs.existsSync(logPath)) {
    let raw = '';
    const st = fs.statSync(logPath);
    const maxBytes = 131072;
    if (st.size > maxBytes) {
      const fd = fs.openSync(logPath, 'r');
      try {
        const buf = Buffer.allocUnsafe(maxBytes);
        const bytesRead = fs.readSync(fd, buf, 0, maxBytes, st.size - maxBytes);
        raw = buf.toString('utf8', 0, bytesRead);
      } finally { fs.closeSync(fd); }
    } else {
      raw = fs.readFileSync(logPath, 'utf8');
    }
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const tail = lines.slice(-250);
    for (const l of tail) {
      if (l.includes('Headless turn #') && l.includes('attached')) stats.headlessStarts++;
      else if (l.includes('Headless turn #') && l.includes('finished')) stats.headlessDone++;
      else if (l.includes('hit time budget')) stats.timeouts900++;
      else if (/Too many concurrent requests|concurrency busy/i.test(l)) stats.rate429++;
      else if (l.includes('Monitor error:')) stats.monitorErrors++;
      else if (l.includes('Network offline')) stats.netWaits++;
      else if (l.includes('Free RAM low')) stats.ramWaits++;
      else if (l.includes('Message sent (')) stats.uiSends++;
      else if (l.includes('Send failed:')) stats.sendFails++;
    }
    stats.lastLines = tail.slice(-8);
  }
  return { slots, logStatsLast250: stats };
}

export function readFillsAuditSummary({ fillsPath = FILLS_AUDIT_PATH, limit = 10 } = {}) {
  if (!fs.existsSync(fillsPath)) return { total: 0, recent: [] };
  const rows = [];
  for (const line of fs.readFileSync(fillsPath, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch {}
  }
  return {
    total: rows.length,
    recent: rows.slice(-Math.max(1, limit)),
  };
}

export function readQaAuditSummary({ dbPath = QA_CACHE_DB, writesPath = QA_WRITES_PATH, limit = 20 } = {}) {
  const recentWrites = [];
  if (fs.existsSync(writesPath)) {
    for (const line of fs.readFileSync(writesPath, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { recentWrites.push(JSON.parse(line)); } catch {}
    }
  }
  let topCached = [];
  let totalEntries = 0;
  if (fs.existsSync(dbPath)) {
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 3000;');
      totalEntries = Number(db.prepare('SELECT COUNT(*) AS n FROM qa_cache').get()?.n || 0);
      topCached = db.prepare('SELECT question, options_json, decision_json, provider, hits, last_hit_at FROM qa_cache ORDER BY hits DESC LIMIT ?').all(Math.max(1, limit)).map((r) => {
        let val = '';
        try {
          const opts = JSON.parse(r.options_json || '[]');
          const dec = JSON.parse(r.decision_json || '{}');
          if (dec.action === 'select_indices') {
            val = (dec.optionIndices || []).map((i) => opts[i]).filter(Boolean).join(', ');
          } else {
            val = dec.textValue || dec.action || '';
          }
        } catch {}
        return { question: r.question, value: val, provider: r.provider, hits: r.hits, lastHitAt: r.last_hit_at };
      });
    } catch {} finally {
      try { db?.close(); } catch {}
    }
  }
  return {
    totalEntries,
    recentWrites: recentWrites.slice(-Math.max(1, limit)),
    topCached,
  };
}

async function readChromeTabs() {
  try {
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return { up: false, tabs: [] };
    const tabs = (await res.json()).filter((t) => t.type === 'page');
    return {
      up: true,
      count: tabs.length,
      tabs: tabs.map((t) => ({ id: String(t.id || '').slice(0, 8), title: String(t.title || '').slice(0, 45), url: String(t.url || '').slice(0, 120) })),
    };
  } catch {
    return { up: false, count: 0, tabs: [] };
  }
}

if (process.argv[1] === __filename) {
const q = readQueueSummary();
const ledger = readLedgerSummary();
const sessions = readClineSessions();
const watcher = readWatcherSummary();
const chrome = await readChromeTabs();

let goal = null;
try {
  if (fs.existsSync(GOAL_PATH)) goal = JSON.parse(fs.readFileSync(GOAL_PATH, 'utf8'));
} catch {}
const applied = q.statusCounts.applied || 0;
const target = Number(goal?.targetApplied || (applied + 200));
const startApplied = Number(goal?.startApplied || 0);
let procFlags = { gateUp: false, wrapperUp: false, pythonwUp: false, keepaliveUp: false };
try {
  const psScript = "$ps = @(Get-CimInstance Win32_Process -Filter \"Name='node.exe' OR Name='cline-app.exe' OR Name='cline-cli.exe' OR Name='pythonw.exe' OR Name='powershell.exe'\"); [PSCustomObject]@{ gateUp = [bool](@($ps | Where-Object { $_.Name -eq 'node.exe' -and [string]$_.CommandLine -match 'prove-100' }).Count -gt 0); wrapperUp = [bool](@($ps | Where-Object { $_.Name -eq 'node.exe' -and [string]$_.CommandLine -match 'submit-100\\.cjs' }).Count -gt 0); pythonwUp = [bool](@($ps | Where-Object { $_.Name -eq 'pythonw.exe' -and [string]$_.CommandLine -match 'cline_auto_continue' }).Count -gt 0); keepaliveUp = [bool](@($ps | Where-Object { $_.Name -eq 'powershell.exe' -and [string]$_.CommandLine -match 'overnight-keepalive\\.ps1' -and [string]$_.CommandLine -notmatch 'Get-CimInstance|-Command\\b' }).Count -gt 0) } | ConvertTo-Json -Compress";
  const rawProcs = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], { encoding: 'utf8', timeout: 12000, windowsHide: true }).trim();
  if (rawProcs) {
    const parsed = JSON.parse(rawProcs);
    procFlags = {
      gateUp: Boolean(parsed?.gateUp),
      wrapperUp: Boolean(parsed?.wrapperUp),
      pythonwUp: Boolean(parsed?.pythonwUp),
      keepaliveUp: Boolean(parsed?.keepaliveUp),
    };
  }
} catch {}
const { pythonwUp, keepaliveUp } = procFlags;
const keepaliveLogPath = path.join(REPO_ROOT, 'out/overnight-keepalive.log');
let keepaliveLogAgeMin = null;
try {
  if (fs.existsSync(keepaliveLogPath)) {
    keepaliveLogAgeMin = Math.round(((Date.now() - fs.statSync(keepaliveLogPath).mtimeMs) / 60000) * 10) / 10;
  }
} catch {}

const out = {
  now: new Date().toISOString(),
  sinceIso,
  goal: { applied, target, progressDone: Math.max(0, applied - startApplied), remaining: Math.max(0, target - applied), gateUp: procFlags.gateUp, wrapperUp: procFlags.wrapperUp },
  flags: {
    stopRoot: fs.existsSync(path.join(REPO_ROOT, 'STOP_AUTOAPPLY.flag')),
    stopPortal: fs.existsSync(path.join(REPO_ROOT, 'state/autoapply/portal-review/STOP_AUTOAPPLY.flag')),
  },
  host: {
    freeRamMiB: Math.round(os.freemem() / 1048576),
    totalRamMiB: Math.round(os.totalmem() / 1048576),
  },
  queue: { statuses: q.statusCounts, queuedByAts: q.queuedByAts, activeLeases: q.leases.filter((l) => l.live).length, staleLeases: q.leases.filter((l) => !l.live).length },
  ledger,
  chrome,
  clineSessions: sessions,
  watcher: { ...watcher, pythonwUp, keepaliveUp, keepaliveLogAgeMin },
  ...(showFills ? { fillsAudit: readFillsAuditSummary() } : {}),
  ...(showQa ? { qaAudit: readQaAuditSummary() } : {}),
  ...(showQaDoc ? { qaDocumentation: buildQaDocumentation() } : {}),
  ...(matchTerm ? { matchedRows: q.matched } : {}),
};

console.log(JSON.stringify(out, null, 2));
}
