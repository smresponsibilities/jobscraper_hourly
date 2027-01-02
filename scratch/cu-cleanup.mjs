import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { classifyPageState } from './cu-inspect.mjs';
import { closeTab, connectCdp, DEFAULT_CDP_PORT, listTargets, openTab } from './lib/cdp.mjs';
import { fetchAtsPostingMetadata, REPO_ROOT } from './lib/value-finder.mjs';
import { classifyJobTitlesBatch } from './lib/semantic-router.mjs';
import { evaluateCandidateJobFit } from '../src/autoapply/fit-rules.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DB_PATH = path.join(REPO_ROOT, 'state/autoapply/portal-review/queue.sqlite');
const LEDGER_PATH = path.join(REPO_ROOT, 'out/manual-cu/ledger.jsonl');
const DOM_STATE_EXPR = `(() => {
  const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  const vis = (el) => { if (!el || el.nodeType !== 1) return false; const s = getComputedStyle(el); if (!s || s.display === 'none' || s.visibility === 'hidden') return false; const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; };
  const fields = [...document.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="button"]), select, textarea, [role="combobox"]')].filter(vis).slice(0, 5).map(() => ({}));
  const buttons = [...document.querySelectorAll('button, input[type="submit"]')].filter(vis).map((b) => ({ text: norm(b.innerText || b.value || '') })).slice(0, 15);
  return { title: document.title || '', bodySnippet: norm(document.body?.innerText || '').slice(0, 1600), fields, buttons };
})()`;

/**
 * Normalize an HTTP(S) job URL into exact (path-preserving) and base (confirmation-suffix-stripped) keys.
 */
export function normalizeJobTabUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return { exact: '', base: '', ghKey: '', hasPath: false };
    const host = u.hostname
      .toLowerCase()
      .replace(/^www\./, '')
      .replace(/^(?:job-)?boards\.greenhouse\.io$/, 'greenhouse.io')
      .replace(/^(?:job-)?boards\.eu\.greenhouse\.io$/, 'eu.greenhouse.io');
    const cleanPath = u.pathname.replace(/\/+$/, '');
    const ghJid = u.searchParams.get('gh_jid') || (/embed\/job_app/i.test(cleanPath) ? u.searchParams.get('token') : '') || (host.endsWith('greenhouse.io') ? (cleanPath.match(/\/jobs\/(\d+)/i)?.[1] || '') : '');
    const ghSlug = u.searchParams.get('for') || (host.endsWith('greenhouse.io') ? (cleanPath.match(/^\/([^/]+)\/jobs\/\d+/i)?.[1] || '') : '');
    const ghKey = ghJid ? `gh:${ghSlug ? ghSlug.toLowerCase() + ':' : ''}${ghJid}` : '';
    const basePath = cleanPath.replace(/\/(?:apply|application|confirmation|submitted|thanks|thank-you|application-received|success|applied)$/i, '');
    const exactQuery = u.searchParams.get('gh_jid') ? `?gh_jid=${u.searchParams.get('gh_jid')}` : u.searchParams.get('token') ? `?token=${u.searchParams.get('token')}` : '';
    const exact = host + (cleanPath || '/') + exactQuery;
    const base = host + (basePath || '/');
    return { exact, base, ghKey, ghIdKey: ghJid ? `ghid:${ghJid}` : '', hasPath: cleanPath.split('/').filter(Boolean).length >= 1 || Boolean(ghJid) };
  } catch {
    return { exact: '', base: '', ghKey: '', ghIdKey: '', hasPath: false };
  }
}

export function isAtsTabUrl(rawUrl) {
  return /greenhouse\.io|lever\.co|ashbyhq\.com|breezy\.hr|smartrecruiters\.com|myworkdayjobs\.com|workable\.com|icims\.com|jobvite\.com|rippling\.com|recruitee\.com|bamboohr\.com|applytojob\.com|dayforcehcm\.com|ultipro\.com/i.test(String(rawUrl || ''));
}

const PARKED_PATH = path.join(REPO_ROOT, 'scratch/parked-manual-rows.txt');

/**
 * Load normalized URLs of jobs already applied/confirmed, paused, parked, or retired in SQLite + manual ledger.
 */
export function loadFinishedJobUrls({ dbPath = DB_PATH, ledgerPath = LEDGER_PATH, parkedPath = PARKED_PATH } = {}) {
  const urls = new Set();
  const add = (raw) => {
    const n = normalizeJobTabUrl(raw);
    if (!n.hasPath) return;
    if (n.exact) urls.add(n.exact);
    if (n.base && !n.exact.includes('?')) urls.add(n.base);
    if (n.ghKey) urls.add(n.ghKey);
    if (n.ghIdKey) urls.add(n.ghIdKey);
  };
  let parkedIds = [];
  if (parkedPath && fs.existsSync(parkedPath)) {
    try {
      parkedIds = fs.readFileSync(parkedPath, 'utf8')
        .split(/\r?\n/)
        .map((l) => l.match(/^(?:autoaply_|harvest_|hunt_)[a-z0-9_]+/i)?.[0])
        .filter(Boolean);
    } catch {}
  }
  if (fs.existsSync(dbPath)) {
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 5000;');
      const rows = db.prepare(`SELECT normalized_url, CASE WHEN json_valid(payload) THEN json_extract(payload, '$.jobUrl') END AS jobUrl, CASE WHEN json_valid(payload) THEN json_extract(payload, '$.confirmationUrl') END AS confirmationUrl FROM applications WHERE status IN ('applied', 'submitted', 'skipped_closed', 'paused_for_review')`).all();
      for (const r of rows) {
        add(r.normalized_url);
        if (r.jobUrl) add(r.jobUrl);
        if (r.confirmationUrl) add(r.confirmationUrl);
      }
      if (parkedIds.length) {
        const stmt = db.prepare(`SELECT normalized_url FROM applications WHERE id = ?`);
        for (const pid of parkedIds) {
          const r = stmt.get(pid);
          if (r?.normalized_url) add(r.normalized_url);
        }
      }
    } catch {} finally {
      try { db?.close(); } catch {}
    }
  }
  if (fs.existsSync(ledgerPath)) {
    try {
      const lines = fs.readFileSync(ledgerPath, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line);
          if (rec?.outcome === 'applied_confirmed' && /^https?:\/\//i.test(String(rec.url || ''))) add(rec.url);
          if (rec?.outcome === 'applied_confirmed' && /^https?:\/\//i.test(String(rec.confirmationUrl || ''))) add(rec.confirmationUrl);
        } catch {}
      }
    } catch {}
  }
  return urls;
}

/**
 * Classify whether an open browser tab should be closed during cleanup, returning reason string or null.
 */
export function classifyCleanupTabReason({ url = '', title = '', domSnap = null, finishedUrls = new Set(), keepUrls = new Set(), allJobs = false, port = DEFAULT_CDP_PORT } = {}) {
  const urlStr = String(url || '');
  const titleStr = String(title || '').toLowerCase();
  const isManualPort = Number(port) === DEFAULT_CDP_PORT;
  const isHttp = /^https?:\/\//i.test(urlStr);
  const ats = isAtsTabUrl(urlStr);

  if (isHttp && /\/(?:confirmation|submitted|thanks|thank-you|application-received|success|applied)(?:\/|\?|#|$)/i.test(urlStr) && (ats || isManualPort)) {
    return 'done_url';
  }
  if (isHttp && /smartrecruiters\.com\/oneclick-ui\/session\/expired/i.test(urlStr)) {
    return 'expired_url';
  }
  if (isManualPort && /^chrome-error:\/\//i.test(urlStr)) {
    return 'chrome_error';
  }
  if (isManualPort && isHttp && /(?:hackerrank\.com\/test|codesignal\.com|codility\.com\/test|testgorilla\.com)/i.test(urlStr)) {
    return 'assessment_wall';
  }
  if (/thank you for applying|thanks for applying|thank you for your (?:interest|application)|application submitted|application has been received|application received|already applied|we have received your application|application sent|your application has been submitted/i.test(titleStr)) {
    return 'done_title';
  }
  if (/page not found|\b404\b|job not found|no longer open|position has been filled|no longer accepting|job is no longer available|form has been expired|session(?: has)? expired|due to inactivity/i.test(titleStr)) {
    return '404_title';
  }
  if (isManualPort && /hackerrank test|sign in to apply|log in to continue|sign in with indeed/i.test(titleStr)) {
    return 'auth_wall_title';
  }
  if (domSnap) {
    const domState = classifyPageState({ ...domSnap, url: urlStr });
    if (domState === 'APPLIED_CONFIRMATION') return 'done_dom';
    if (domState === 'CLOSED_OR_EXPIRED') return '404_dom';
    if (isManualPort && domState === 'LOGIN_OR_AUTH_WALL') return 'auth_wall_dom';
    const hasForm = (domSnap.fields || []).length >= 2 && (domSnap.buttons || []).some((b) => /submit|apply|next|continue/i.test(b.text));
    const domTxt = String((domSnap.title || '') + ' ' + (domSnap.bodySnippet || '')).toLowerCase();
    if (!hasForm && /thanks for applying|thank you for your (?:interest|application)|(?:your )?application (?:has been |was )?(?:submitted|received|sent)|we(?:'ve| have) received your application|application sent/i.test(domTxt)) {
      return 'done_dom';
    }
    if (!hasForm && /no longer accepting applications|this position has been filled|job you are looking for is no longer|this role is closed|job has expired|form has been expired|due to inactivity/i.test(domTxt)) {
      return '404_dom';
    }
  }
  if (isHttp && finishedUrls.size > 0) {
    const norm = normalizeJobTabUrl(urlStr);
    if (norm.hasPath && (finishedUrls.has(norm.exact) || (!norm.exact.includes('?') && finishedUrls.has(norm.base)) || (norm.ghKey && finishedUrls.has(norm.ghKey)) || (norm.ghIdKey && finishedUrls.has(norm.ghIdKey)))) {
      return 'applied_in_db';
    }
  }
  const isChromeNoise = /^chrome:\/\/newtab/i.test(urlStr) || urlStr === '';
  if (isManualPort && isChromeNoise) return 'newtab';

  const normDedup = isHttp ? normalizeJobTabUrl(urlStr) : null;
  const dedupKey = normDedup ? (normDedup.ghIdKey || normDedup.ghKey || normDedup.exact || urlStr.split('#')[0]) : '';
  const isDup = Boolean(dedupKey) && keepUrls.has(dedupKey);
  if (dedupKey) keepUrls.add(dedupKey);

  if (isManualPort && allJobs) return 'allJobs';
  if (isDup && (ats || isManualPort)) return 'dup';
  return null;
}

async function probeTabDomState(wsUrl, timeoutMs = 2500) {
  if (!wsUrl) return null;
  let cdp;
  try {
    cdp = await connectCdp(wsUrl, timeoutMs);
    return await cdp.evalJs(DOM_STATE_EXPR, { timeout: timeoutMs });
  } catch {
    return null;
  } finally {
    try { cdp?.close(); } catch {}
  }
}

export async function cleanupPortTabs({ port, allJobs = false, checkDom = true, getFinishedUrls }) {
  let targets;
  try {
    targets = await listTargets(port);
  } catch (err) {
    return { port, skipped: true, reason: err.message };
  }

  let pages = targets.filter((t) => t.type === 'page');
  const hasInspectableHttpTab = pages.some((t) => /^https?:\/\//i.test(String(t.url || '')) && (Number(port) === DEFAULT_CDP_PORT || allJobs || isAtsTabUrl(t.url || '')));
  const finishedUrls = hasInspectableHttpTab ? getFinishedUrls() : new Set();
  const isManualPort = Number(port) === DEFAULT_CDP_PORT;
  const hasBlank = pages.some((p) => (p.url || '').startsWith('about:blank'));
  if (isManualPort && !hasBlank && pages.length > 0) {
    await openTab('about:blank', port).catch(() => {});
    targets = await listTargets(port);
    pages = targets.filter((t) => t.type === 'page');
  }

  const keepUrls = new Set();
  const closed = [];
  const anchor = pages.find((p) => (p.url || '').startsWith('about:blank'));
  let remaining = pages.length;

  for (const p of pages) {
    if (anchor && p.id === anchor.id) continue;
    const url = String(p.url || '');
    const title = String(p.title || '');
    if (url.startsWith('chrome-extension://') || url.startsWith('devtools://')) continue;

    let reason = url.startsWith('about:blank')
      ? (isManualPort ? 'extra_blank' : null)
      : classifyCleanupTabReason({ url, title, finishedUrls, keepUrls, allJobs, port });
    if (!reason && checkDom && p.webSocketDebuggerUrl && !url.startsWith('about:blank') && (isAtsTabUrl(url) || (isManualPort && /^https?:\/\//i.test(url)))) {
      const domSnap = await probeTabDomState(p.webSocketDebuggerUrl);
      if (domSnap) {
        reason = classifyCleanupTabReason({ url, title, domSnap, finishedUrls, keepUrls: new Set(), allJobs, port });
      }
    }

    if (reason) {
      if (remaining <= 1) {
        await openTab('about:blank', port).catch(() => {});
        remaining++;
      }
      if (await closeTab(p.id, port)) {
        closed.push({ port, id: p.id, url, reason });
        remaining--;
      }
    }
  }
  return { port, before: pages.length, after: remaining, closedCount: closed.length, closed };
}

/**
 * Clean finished/applied/404/duplicate Chrome tabs across active CDP ports while keeping an anchor tab open.
 */
export async function cleanupTabs({ port, ports, allJobs = false, checkDom = true, maxTabs = 0 } = {}) {
  const candidatePorts = Array.isArray(ports) && ports.length
    ? [...new Set(ports.map(Number))]
    : port !== undefined
      ? [Number(port)]
      : [...new Set([DEFAULT_CDP_PORT, 9222])];

  let finishedUrlsCache = null;
  const getFinishedUrls = () => (finishedUrlsCache ??= loadFinishedJobUrls());
  const portResults = [];
  for (const p of candidatePorts) {
    const r = await cleanupPortTabs({ port: p, allJobs, checkDom, getFinishedUrls });
    if (!r.skipped && maxTabs > 0 && Number(p) === DEFAULT_CDP_PORT) {
      try {
        const curPages = (await listTargets(p)).filter((t) => t.type === 'page' && !/^(?:about:blank|chrome-extension:|devtools:)/i.test(t.url || ''));
        if (curPages.length > maxTabs) {
          const excess = curPages.slice(0, curPages.length - maxTabs);
          for (const ex of excess) {
            if (await closeTab(ex.id, p)) {
              r.closed.push({ port: p, id: ex.id, url: ex.url, reason: 'excess_tab_cap' });
              r.closedCount++;
              r.after = Math.max(1, r.after - 1);
            }
          }
        }
      } catch {}
    }
    portResults.push(r);
  }

  const active = portResults.filter((r) => !r.skipped);
  if (active.length === 0) {
    return { skipped: true, reason: portResults.map((r) => `${r.port}:${r.reason}`).join('; '), portsChecked: candidatePorts };
  }

  const closed = active.flatMap((r) => r.closed);
  return {
    before: active.reduce((s, r) => s + r.before, 0),
    after: active.reduce((s, r) => s + r.after, 0),
    closedCount: closed.length,
    closed,
    portsChecked: active.map((r) => r.port),
  };
}

const CACHE_SUBDIRS = [
  'Default/Cache',
  'Default/Code Cache',
  'Default/GPUCache',
  'Default/DawnCache',
  'Default/DawnWebGPUCache',
  'Default/Service Worker/CacheStorage',
  'Default/Service Worker/ScriptCache',
  'GPUPersistentCache/DawnGraphiteCache',
  'GrShaderCache',
  'ShaderCache',
  'DawnCache',
  'Crashpad/reports',
];

function rmContentsBestEffort(dirPath, { maxAgeMs = 0, force = false } = {}) {
  let removed = 0;
  if (!dirPath || !fs.existsSync(dirPath)) return 0;
  const now = Date.now();
  let entries = [];
  try { entries = fs.readdirSync(dirPath, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const full = path.join(dirPath, e.name);
    try {
      const st = fs.statSync(full);
      if (!force && maxAgeMs > 0 && (now - st.mtimeMs) < maxAgeMs) continue;
      fs.rmSync(full, { recursive: true, force: true });
      removed++;
    } catch {}
  }
  return removed;
}

/**
 * Scrub stale Chromium caches and dead legacy lane profiles without touching cookies/logins/preferences.
 */
export function cleanupBrowserCaches({ maxAgeDays = 7, force = false } = {}) {
  let cleaned = 0;
  const stateDir = path.join(REPO_ROOT, 'state/autoapply');
  let liveCmds = '';
  try {
    liveCmds = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      "(Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | ForEach-Object { $_.CommandLine }) -join \"`n\"",
    ], { encoding: 'utf8', timeout: 5000, windowsHide: true }).toLowerCase();
  } catch {}
  const maxLegacyMs = maxAgeDays * 86400_000;
  if (fs.existsSync(stateDir)) {
    for (const entry of fs.readdirSync(stateDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^(?:browser-profile|manual-cu-profile|sr-profile)/i.test(entry.name)) continue;
      const profDir = path.join(stateDir, entry.name);
      const isLegacy = /^browser-profile-(?:lane-|test$)/i.test(entry.name);
      const inUse = liveCmds.includes(entry.name.toLowerCase());
      if (isLegacy && !inUse) {
        try {
          const st = fs.statSync(profDir);
          if (force || (Date.now() - st.mtimeMs) > maxLegacyMs) {
            fs.rmSync(profDir, { recursive: true, force: true });
            cleaned++;
            continue;
          }
        } catch {}
      }
      if (!inUse || force) {
        for (const sub of CACHE_SUBDIRS) {
          cleaned += rmContentsBestEffort(path.join(profDir, sub), { maxAgeMs: force ? 0 : 12 * 3600_000, force });
        }
      }
    }
  }
  const cuRoot = 'D:\\computerusemcp';
  if (fs.existsSync(cuRoot)) {
    for (const entry of fs.readdirSync(cuRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dirName = entry.name;
      const profDir = path.join(cuRoot, dirName);
      if (/^manual-cu-profile$/i.test(dirName)) {
        for (const sub of CACHE_SUBDIRS) {
          cleaned += rmContentsBestEffort(path.join(profDir, sub), { maxAgeMs: force ? 0 : 2 * 3600_000, force });
        }
      } else if (/^(?:cu-profile-|profile-fresh-)/i.test(dirName) && !liveCmds.includes(dirName.toLowerCase())) {
        try {
          const st = fs.statSync(profDir);
          if (/^profile-fresh-/i.test(dirName) && (force || (Date.now() - st.mtimeMs) > 24 * 3600_000)) {
            fs.rmSync(profDir, { recursive: true, force: true });
            cleaned++;
            continue;
          }
          for (const sub of CACHE_SUBDIRS) {
            cleaned += rmContentsBestEffort(path.join(profDir, sub), { maxAgeMs: force ? 0 : 2 * 3600_000, force });
          }
        } catch {}
      }
    }
  }
  return cleaned;
}

export function loadReferencedScreenshots(ledgerPath = LEDGER_PATH) {
  const keys = new Set();
  if (!ledgerPath || !fs.existsSync(ledgerPath)) return keys;
  try {
    for (const line of fs.readFileSync(ledgerPath, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      const raw = String(rec?.screenshot || '').trim();
      if (!raw || /^none$/i.test(raw)) continue;
      const norm = raw.replace(/\\/g, '/').toLowerCase();
      keys.add(norm);
      keys.add(path.posix.basename(norm));
    }
  } catch {}
  return keys;
}

/**
 * Remove ephemeral temporary files (_*.mjs, temp PNG screenshots) from scratch/, out/, and D:\autoapply-tmp.
 */
export function cleanupScratchFiles({ maxScreenshotAgeHours = 2, maxScratchAgeMinutes = 30, force = false } = {}) {
  const removed = [];
  const cutoffMs = Date.now() - maxScreenshotAgeHours * 3600_000;
  const scratchCutoffMs = force ? Date.now() + 1000 : Date.now() - maxScratchAgeMinutes * 60_000;
  const oneOffBypassCutoffMs = force ? Date.now() + 1000 : Date.now() - Math.max(maxScratchAgeMinutes, 60) * 60_000;
  const captureCutoffMs = force ? Date.now() + 1000 : Date.now() - 6 * 3600_000;
  let tracked = new Set();
  let gitTrackedOk = false;
  try {
    const out = execFileSync('git', ['ls-files', 'scratch'], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15000 });
    tracked = new Set(out.split(/\r?\n/).filter(Boolean).map((p) => path.basename(p)));
    gitTrackedOk = tracked.size > 0;
  } catch {}
  const protectedKitScripts = new Set([
    'cu-launch3.mjs', 'gh-otp-finish.mjs', 'kaseya-fill.mjs', 'kit-clickat.mjs',
    'kit-insert.mjs', 'kit-park.mjs', 'kit-typeidx.mjs', 'kit-upload-dt.mjs',
    'latest-gh.mjs', 'latest-other.mjs', 'park-sr.mjs', 'row-url.mjs',
  ]);
  for (const entry of fs.readdirSync(__dirname, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    if (tracked.has(name) || protectedKitScripts.has(name)) continue;
    const full = path.join(__dirname, name);
    const isTempScript = /^(?:_|tmp-).*\.(?:mjs|js|cjs|json|txt|log|err|png|jpg|jpeg)$/i.test(name);
    const isOneOffBypass = gitTrackedOk && /^(?:bz|lv|rs)\d*(?:-.*)?\.mjs$|^fix-combobox-.*\.mjs$|^gh-(?:fill.*|scopely|pure\d*|final.*|react-select|otp-peek)\.mjs$|^(?:ashby|lever|shin)-.*\.mjs$|^(?:triage-pool|mb-console|find-rows)\.mjs$/i.test(name);
    const isTempShot = /^_?inspect_tmp_.*\.(?:png|jpg|jpeg)$/i.test(name);
    if (isTempScript || isTempShot || isOneOffBypass) {
      try {
        const st = fs.statSync(full);
        const ageCutoff = isOneOffBypass ? oneOffBypassCutoffMs : scratchCutoffMs;
        if (st.mtimeMs < ageCutoff || st.size === 0) {
          fs.unlinkSync(full);
          removed.push(path.relative(REPO_ROOT, full));
        }
      } catch {}
    }
  }
  const manualCuDir = path.join(REPO_ROOT, 'out/manual-cu');
  const keepManualFiles = new Set(['ledger.jsonl', 'revert-log.txt', 'parked-manual-rows.txt', 'batch-run.log', 'no-llm-learnings.jsonl']);
  const referencedShots = loadReferencedScreenshots(LEDGER_PATH);
  if (fs.existsSync(manualCuDir)) {
    for (const entry of fs.readdirSync(manualCuDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const name = entry.name;
      if (keepManualFiles.has(name)) continue;
      const lowerName = name.toLowerCase();
      if (referencedShots.has(lowerName) || referencedShots.has(`out/manual-cu/${lowerName}`)) continue;
      const isEphemeral = /\.(?:png|jpg|jpeg|err|log|pid)$/i.test(name) ||
        /^(?:_|tmp-|wave\d+)/i.test(name) ||
        /(?:-ocr\.txt|-fields\.json|-labels\.json|-answers\.json|-\d+-\d+\.json|-fields-\d+\.json|-text\.txt)$/i.test(name);
      if (!isEphemeral) continue;
      const full = path.join(manualCuDir, name);
      try {
        const st = fs.statSync(full);
        if (force || st.mtimeMs < cutoffMs || /\.pid$/i.test(name) || /^(?:_list|tmp-|wave\d+)/i.test(name)) {
          fs.unlinkSync(full);
          removed.push(path.relative(REPO_ROOT, full));
        }
      } catch {}
    }
  }
  const outDir = path.join(REPO_ROOT, 'out');
  const keepOutFiles = new Set([
    'overnight-keepalive.log',
    'cline-handover-checkpoint.md',
    'nightly-report.md',
    'overnight-report.md',
    'prove-100-report.md',
    'queue-snapshot.sqlite',
    'submit-100.log',
    'submit-100.stop',
    'submit-100.lock',
    'submit-100-results.jsonl',
    'submit-100-deferrals.jsonl',
    'cu-overnight.log',
    'cu-overnight-heartbeat.jsonl',
    'active-handhold-state.json',
    'agent-heartbeat.txt',
  ]);
  const staleLogCutoffMs = force ? Date.now() + 1000 : Date.now() - Math.max(maxScratchAgeMinutes, 120) * 60_000;
  const staleScriptCutoffMs = force ? Date.now() + 1000 : Date.now() - Math.max(maxScratchAgeMinutes, 90) * 60_000;
  if (fs.existsSync(outDir)) {
    for (const entry of fs.readdirSync(outDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const name = entry.name;
      const full = path.join(outDir, name);
      if (keepOutFiles.has(name) || /^submit-100(?:-|$)/i.test(name) || /^cu-overnight/i.test(name) || /^captcha-solver(?:\.err)?\.log$/i.test(name)) continue;
      const ext = path.extname(name).toLowerCase();
      if (ext === '.md' || ext === '.sqlite') continue;
      const isTmpNamed = /^(?:tmp[-_]|batch|slices|harvest|submit100-row-)/i.test(name);
      const isLogLike = ['.out', '.err', '.pid', '.tmp', '.done', '.exit', '.log'].includes(ext) || /\.bak(?:-|$)/i.test(name);
      const isScriptOrTxt = ['.txt', '.js', '.mjs', '.cjs', '.ps1', '.ts'].includes(ext);
      const isTempJson = ext === '.json' && (/^(?:tmp[-_]|batch|slices|harvest|ans[-_]|answers[-_]|autoaply_[a-z0-9_]+-|harvest_[a-z0-9_]+-)/i.test(name) || /(?:-answers|-controls|-entry|-fields|-labels|-fill)\.json$/i.test(name));
      if (!isLogLike && !isScriptOrTxt && !isTempJson && !isTmpNamed) continue;
      try {
        const st = fs.statSync(full);
        const ageCutoff = isTmpNamed
          ? scratchCutoffMs
          : isLogLike
            ? staleLogCutoffMs
            : isTempJson
              ? captureCutoffMs
              : staleScriptCutoffMs;
        const staleZeroByte = st.size === 0 && st.mtimeMs < (Date.now() - 5 * 60_000);
        if (force || staleZeroByte || st.mtimeMs < ageCutoff) {
          fs.unlinkSync(full);
          removed.push(path.relative(REPO_ROOT, full));
        }
      } catch {}
    }
  }
  const tmpRoot = process.env.AUTOAPPLY_TMP_DIR || 'D:\\autoapply-tmp';
  const autoapplyTmpRemoved = rmContentsBestEffort(tmpRoot, { maxAgeMs: Math.max(maxScratchAgeMinutes, 60) * 60_000, force });
  const cachesCleaned = cleanupBrowserCaches({ force });
  for (const entry of fs.readdirSync(REPO_ROOT, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (/^(?:HANDOFFwave.*\.tmp|tmp-.*\.log)$/i.test(entry.name)) {
      const full = path.join(REPO_ROOT, entry.name);
      try {
        const st = fs.statSync(full);
        if (force || st.mtimeMs < scratchCutoffMs) {
          fs.unlinkSync(full);
          removed.push(entry.name);
        }
      } catch {}
    }
  }
  let handoffCompacted = { compacted: false };
  try {
    handoffCompacted = compactHandoff();
  } catch (err) {
    handoffCompacted = { compacted: false, error: err?.message || String(err) };
  }
  return { removedCount: removed.length, removed, autoapplyTmpRemoved, cachesCleaned, handoffCompacted };
}

/**
 * Keep HANDOFF.md compact (< 512 KB) by trimming corrupted >20KB/mojibake lines while preserving
 * recent WAVE checkpoints and the Decisions / Git workflow / Useful commands handbook sections.
 */
export function compactHandoff({ handoffPath = path.join(REPO_ROOT, 'HANDOFF.md'), maxBytes = 512 * 1024 } = {}) {
  if (!fs.existsSync(handoffPath)) return { compacted: false };
  const beforeBytes = fs.statSync(handoffPath).size;
  if (beforeBytes <= maxBytes) return { compacted: false, beforeBytes };
  let lines;
  try {
    lines = fs.readFileSync(handoffPath, 'utf8').split(/\r?\n/);
  } catch (err) {
    return { compacted: false, beforeBytes, error: 'read:' + (err?.code || err?.message || String(err)) };
  }
  const recentWaves = [];
  for (const l of lines) {
    if (recentWaves.length >= 60) break;
    if (!l.trim()) continue;
    if (l.length > 15000 || /Ãƒ|Ã¢â‚¬|Ã‚/.test(l)) continue;
    if (/^-\s+WAVE-/i.test(l)) recentWaves.push(l);
  }
  const decIdx = lines.findIndex((l) => /^##\s+Decisions that aren't obvious/i.test(l));
  const stopIdx = lines.findIndex((l, idx) => decIdx >= 0 && idx > decIdx && /^##\s+(?:If the user asks|Autoapply repair)/i.test(l));
  const handbook = decIdx >= 0
    ? lines.slice(decIdx, stopIdx > decIdx ? stopIdx : decIdx + 300).filter((l) => l.length <= 15000)
    : [];
  const next = [
    ...recentWaves,
    '',
    '<!-- Compacted oversized/corrupted historical waves cleanly by scratch/cu-cleanup.mjs -->',
    '',
    ...handbook,
  ].join('\n').trimEnd() + '\n';
  const tmpPath = handoffPath + '.compact.tmp';
  try {
    fs.writeFileSync(tmpPath, next, 'utf8');
    fs.renameSync(tmpPath, handoffPath);
    return { compacted: true, beforeBytes, afterBytes: Buffer.byteLength(next, 'utf8') };
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    try {
      const fd = fs.openSync(handoffPath, 'r+');
      try {
        const buf = Buffer.from(next, 'utf8');
        fs.writeSync(fd, buf, 0, buf.length, 0);
        fs.ftruncateSync(fd, buf.length);
      } finally { fs.closeSync(fd); }
      return { compacted: true, beforeBytes, afterBytes: Buffer.byteLength(next, 'utf8'), via: 'truncate' };
    } catch (err2) {
      return { compacted: false, beforeBytes, error: 'write:' + (err2?.code || err?.code || err2?.message || err?.message) };
    }
  }
}

/**
 * Clean stale locks/closed rows in queue.sqlite and optionally live-probe fast ATS URLs via public APIs.
 */
export async function cleanupQueue({ probeLiveCount = 0, semanticTitles = false, semanticOffline = true, dbPath = DB_PATH, parkedPath = (dbPath === DB_PATH ? PARKED_PATH : null) } = {}) {
  if (!fs.existsSync(dbPath)) return { skipped: true, reason: 'queue.sqlite missing' };
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 15000;');

  let fixedOwners = 0;
  let movedClosed = 0;
  let movedPolluters = 0;
  let movedDuplicates = 0;
  let movedSemanticNonTech = 0;
  let syncedParked = 0;
  let movedPausedNonFit = 0;
  let movedPausedClosed = 0;
  let probedDead = 0;

  try {
    db.exec('CREATE INDEX IF NOT EXISTS idx_apps_status_id ON applications(status, id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_apps_normalized_url ON applications(normalized_url)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_apps_status_url ON applications(status, normalized_url, id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_apps_owner_active ON applications(owner, status, id, expires) WHERE owner IS NOT NULL');

    // Build fast dedup lookup of already-applied jobs so duplicate queued rows stop churning turns.
    const appliedGhIds = new Set();
    const appliedCoTitles = new Set();
    const appliedRows = db.prepare(`SELECT normalized_url, CASE WHEN json_valid(payload) THEN json_extract(payload, '$.company') ELSE '' END AS company, CASE WHEN json_valid(payload) THEN json_extract(payload, '$.title') ELSE '' END AS title FROM applications WHERE status IN ('applied', 'submitted')`).all();
    for (const a of appliedRows) {
      const u = String(a.normalized_url || '');
      const ghM = u.match(/(?:[?&](?:token|gh_jid)=|\/jobs\/)(\d{5,})/i);
      if (ghM && /greenhouse\.io/i.test(u)) appliedGhIds.add(ghM[1]);
      const co = String(a.company || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
      const ti = String(a.title || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
      if (co && ti) appliedCoTitles.add(`${co}|${ti}`);
    }

    db.exec('BEGIN IMMEDIATE');
    const badLeases = db.prepare(`UPDATE applications SET owner = NULL, expires = NULL WHERE status IN ('queued', 'paused_for_review') AND owner IS NOT NULL AND (owner = 'hourly_harvester' OR typeof(expires) = 'text' OR expires IS NULL OR CAST(expires AS INTEGER) < ?)`).run(Date.now());
    const terminalLeases = db.prepare(`UPDATE applications SET owner = NULL, expires = NULL WHERE status IN ('applied', 'submitted', 'skipped', 'skipped_closed') AND (owner IS NOT NULL OR expires IS NOT NULL)`).run();
    const clearedTransientErrs = db.prepare(`UPDATE applications SET last_error = NULL WHERE status = 'queued' AND (last_error LIKE 'Runner timed out%' OR last_error LIKE 'Runner interrupted%' OR last_error LIKE 'Job timed out%' OR last_error = 'unparked_mislabeled_gh_gate')`).run();
    const pausedValidationErrs = db.prepare(`UPDATE applications SET status = 'paused_for_review', owner = NULL, expires = NULL WHERE status = 'queued' AND last_error LIKE 'Validation or field errors%' AND (json_extract(payload, '$.receipt') IS NULL OR json_extract(payload, '$.receipt') = '')`).run();
    fixedOwners = Number(badLeases.changes || 0) + Number(terminalLeases.changes || 0) + Number(clearedTransientErrs.changes || 0) + Number(pausedValidationErrs.changes || 0);
    // Recover stale expired 'applying' rows that have NOT reached dispatch/receipt
    const nowMs = Date.now();
    const staleApplying = db.prepare(`SELECT id, owner, expires, payload FROM applications WHERE status = 'applying'`).all();
    for (const row of staleApplying) {
      const expMs = typeof row.expires === 'number' ? row.expires : Date.parse(String(row.expires || '')) || 0;
      const stale = !row.expires || (expMs > 0 && expMs < nowMs - 15 * 60_000);
      if (!stale) continue;
      let p = {};
      try { p = JSON.parse(row.payload || '{}'); } catch {}
      const dispatched = p.submissionAttempted === true && !String(p.submissionPhase || '').startsWith('q02_pre_submit');
      if (dispatched || p.receipt) continue;
      db.prepare(`UPDATE applications SET status = 'queued', owner = NULL, expires = NULL, last_error = COALESCE(last_error, 'STALE_APPLYING_LEASE_RECOVERED') WHERE id = ? AND status = 'applying'`).run(row.id);
      fixedOwners++;
    }

    const queuedRows = db.prepare(`SELECT id, normalized_url, payload FROM applications WHERE status = 'queued'`).all();
    const markClosedStmt = db.prepare(`UPDATE applications SET status = 'skipped_closed', owner = NULL, expires = NULL, last_error = ? WHERE id = ? AND status = 'queued' AND (json_extract(payload, '$.receipt') IS NULL OR json_extract(payload, '$.receipt') = '')`);
    const markNonFitStmt = db.prepare(`UPDATE applications SET status = 'skipped', owner = NULL, expires = NULL, last_error = ? WHERE id = ? AND status = 'queued' AND (json_extract(payload, '$.receipt') IS NULL OR json_extract(payload, '$.receipt') = '')`);
    const markDupStmt = db.prepare(`UPDATE applications SET status = 'skipped_duplicate', owner = NULL, expires = NULL, last_error = ? WHERE id = ? AND status = 'queued' AND (json_extract(payload, '$.receipt') IS NULL OR json_extract(payload, '$.receipt') = '')`);

    const parkedReasonMap = new Map();
    if (parkedPath && fs.existsSync(parkedPath)) {
      for (const line of fs.readFileSync(parkedPath, 'utf8').split(/\r?\n/)) {
        if (!line.trim() || /\|\s*RECOVERED_AT=/.test(line)) continue;
        const m = line.match(/^([a-z0-9][a-z0-9_-]*)\s*\|[^|]*\|(.*)$/i);
        if (m) parkedReasonMap.set(m[1], m[2].trim().slice(0, 180) || 'MANUAL_PARKED');
      }
    }
    const syncParkedStmt = db.prepare(`UPDATE applications SET status = 'paused_for_review', owner = NULL, expires = NULL, last_error = COALESCE(NULLIF(last_error, ''), ?) WHERE id = ? AND status = 'queued' AND (json_extract(payload, '$.receipt') IS NULL OR json_extract(payload, '$.receipt') = '')`);

    let movedNonFit = 0;
    const probeCandidates = [];
    const semanticCheckQueue = [];
    for (const r of queuedRows) {
      let p = {};
      try { p = JSON.parse(r.payload || '{}'); } catch {}
      const reason = String(p.reasonCode || p.reason || '').toUpperCase();
      if (reason === 'SKIPPED_CLOSED') {
        markClosedStmt.run('SKIPPED_CLOSED_HYGIENE', r.id);
        movedClosed++;
        continue;
      }
      const sa = p.submissionAttempted === true && !String(p.submissionPhase || '').startsWith('q02_pre_submit');
      if (!sa && !p.receipt) {
        const ghM = String(r.normalized_url || '').match(/(?:[?&](?:token|gh_jid)=|\/jobs\/)(\d{5,})/i);
        const coTitle = `${String(p.company || '').toLowerCase().replace(/[^a-z0-9]+/g, '')}|${String(p.title || '').toLowerCase().replace(/[^a-z0-9]+/g, '')}`;
        if ((ghM && /greenhouse\.io/i.test(r.normalized_url || '') && appliedGhIds.has(ghM[1])) || (coTitle.length > 3 && appliedCoTitles.has(coTitle))) {
          movedDuplicates += Number(markDupStmt.run('ALREADY_APPLIED_DEDUP', r.id).changes || 0);
          continue;
        }
        const isWd = /myworkdayjobs\.com/i.test(r.normalized_url || '');
        const fit = evaluateCandidateJobFit({ company: p.company, title: String(p.title || ''), location: String(p.location || ''), url: r.normalized_url, description: isWd ? '' : (p.description || ''), allowPlainRemote: true });
        if (!fit.allowed) {
          if (fit.reasons?.[0] === 'isolated_tenant' || fit.reasons?.[0] === 'clinical_non_tech_polluter') {
            markClosedStmt.run('POLLUTER_NON_TECH_RETIRED', r.id);
            movedPolluters++;
          } else {
            markNonFitStmt.run('QUEUE_HYGIENE_NON_FIT', r.id);
            movedNonFit++;
          }
          continue;
        }
        if (parkedReasonMap.has(r.id)) {
          syncedParked += Number(syncParkedStmt.run(parkedReasonMap.get(r.id), r.id).changes || 0);
          continue;
        }
        const postedMs = Date.parse(String(p.postedAt || p.publishedAt || p.discoveredAt || '')) || 0;
        const staleDays = postedMs ? (Date.now() - postedMs) / 86400_000 : 0;
        // Never allow boostedAt to rescue zombie postings older than 540 days.
        if (staleDays > 540) {
          markNonFitStmt.run('STALE_POSTING_OVER_540D', r.id);
          movedNonFit++;
          continue;
        }
        if (semanticTitles && p.title) {
          semanticCheckQueue.push({ id: r.id, title: String(p.title || '') });
        }
      }
      if (probeLiveCount > 0 && (/greenhouse\.io|lever\.co|ashbyhq\.com|smartrecruiters\.com|breezy\.hr|teamtailor\.com|recruitee\.com|workable\.com|amazon\.jobs/i.test(r.normalized_url || '') || /^https?:\/\/[^/]+\/o\/[^/?#]+/i.test(r.normalized_url || ''))) {
        if (!sa) probeCandidates.push({ id: r.id, url: r.normalized_url });
      }
    }

    // Retire permanent non-fit/geo/closed rejects out of paused_for_review into skipped/skipped_closed (preserves Q02)
    const pausedRows = db.prepare(`SELECT id, normalized_url, last_error, json_extract(payload, '$.title') AS title, json_extract(payload, '$.company') AS company, json_extract(payload, '$.location') AS location, json_extract(payload, '$.submissionAttempted') AS sa, json_extract(payload, '$.submissionPhase') AS sp, (payload LIKE '%q02_dispatch_sent%') AS q02_sent, COALESCE(NULLIF(last_error,''), json_extract(payload, '$.reasonCode'), json_extract(payload, '$.reason'), '') AS eff_reason FROM applications WHERE status = 'paused_for_review' AND (json_extract(payload, '$.receipt') IS NULL OR json_extract(payload, '$.receipt') = '') AND json_extract(payload, '$.submittedAt') IS NULL`).all();
    const retirePausedSkipStmt = db.prepare(`UPDATE applications SET status = 'skipped', owner = NULL, expires = NULL WHERE id = ? AND status = 'paused_for_review' AND (json_extract(payload, '$.receipt') IS NULL OR json_extract(payload, '$.receipt') = '')`);
    const retirePausedSkipReasonStmt = db.prepare(`UPDATE applications SET status = 'skipped', owner = NULL, expires = NULL, last_error = ? WHERE id = ? AND status = 'paused_for_review' AND (json_extract(payload, '$.receipt') IS NULL OR json_extract(payload, '$.receipt') = '')`);
    const retirePausedClosedStmt = db.prepare(`UPDATE applications SET status = 'skipped_closed', owner = NULL, expires = NULL WHERE id = ? AND status = 'paused_for_review' AND (json_extract(payload, '$.receipt') IS NULL OR json_extract(payload, '$.receipt') = '')`);
    for (const pr of pausedRows) {
      const sa = (pr.sa === 1 || pr.sa === 'true' || pr.sa === true) && !String(pr.sp || '').startsWith('q02_pre_submit');
      if (sa || pr.q02_sent) continue;
      const err = String(pr.eff_reason || '').trim();
      if (/^SR_FORM_UNAVAILABLE$/i.test(err)) {
        movedPausedClosed += Number(retirePausedClosedStmt.run(pr.id).changes || 0);
      } else if (/^(?:CAPTCHA_PRESENT_NON_TECH|GEO_KNOCKOUT|geo_outside_workcountries|ineligible_jd_location|ROLE_MISMATCH|NON_TECH\b|ineligible_role|NO_TRUTHFUL_OPTION(?:\/GEO)?|GEO\/ROLE|GEO\/LANGUAGE|Ineligible role title\/level:|NON_TECH \+ GEO)/i.test(err)) {
        movedPausedNonFit += Number(retirePausedSkipStmt.run(pr.id).changes || 0);
      } else if (!/q02_dispatch/i.test(err) && (pr.title || pr.location)) {
        const fit = evaluateCandidateJobFit({
          title: pr.title || '',
          company: pr.company || '',
          location: pr.location || '',
          url: pr.normalized_url || '',
        });
        if (!fit.allowed) {
          const tag = `PAUSED_NON_FIT:${String(fit.reason || 'non_fit').replace(/\s+/g, ' ').slice(0, 64)}`;
          movedPausedNonFit += Number(retirePausedSkipReasonStmt.run(tag, pr.id).changes || 0);
        }
      }
    }
    db.exec('COMMIT');

    if (semanticTitles && semanticCheckQueue.length > 0) {
      try {
        const verdicts = await classifyJobTitlesBatch(
          semanticCheckQueue.map((x) => x.title),
          { offlineOnly: semanticOffline }
        );
        const dropIds = [];
        for (let i = 0; i < semanticCheckQueue.length; i++) {
          if (verdicts[i] && verdicts[i].allowed === false) dropIds.push(semanticCheckQueue[i].id);
        }
        if (dropIds.length) {
          db.exec('BEGIN IMMEDIATE');
          for (const id of dropIds) {
            movedSemanticNonTech += Number(markNonFitStmt.run('SEMANTIC_NON_TECH_TITLE', id).changes || 0);
          }
          db.exec('COMMIT');
        }
      } catch {
        try { db.exec('ROLLBACK'); } catch {}
      }
    }

    if (probeCandidates.length > 0 && probeLiveCount > 0) {
      const rankUrl = (u) => /breezy\.hr|recruitee\.com|teamtailor\.com|workable\.com|greenhouse\.io/i.test(u) ? 0 : /lever\.co|smartrecruiters\.com/i.test(u) ? 1 : 2;
      probeCandidates.sort((a, b) => rankUrl(a.url) - rankUrl(b.url));
      const slice = probeCandidates.slice(0, probeLiveCount);
      const deadIds = [];
      for (let i = 0; i < slice.length; i += 10) {
        const batch = slice.slice(i, i + 10);
        const results = await Promise.all(batch.map(async (item) => ({ item, meta: await fetchAtsPostingMetadata(item.url, 4000) })));
        for (const r of results) {
          if (r.meta.live === false) deadIds.push(r.item.id);
        }
      }
      if (deadIds.length) {
        db.exec('BEGIN IMMEDIATE');
        for (const id of deadIds) {
          markClosedStmt.run('API_404_OR_UNLISTED', id);
          probedDead++;
        }
        db.exec('COMMIT');
      }
    }

    const counts = db.prepare(`SELECT status, COUNT(*) c FROM applications GROUP BY status`).all();
    return { fixedOwners, movedClosed, movedPolluters, movedNonFit, movedDuplicates, movedSemanticNonTech, syncedParked, movedPausedNonFit, movedPausedClosed, probed: Math.min(probeCandidates.length, probeLiveCount), probedDead, statusCounts: counts };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  } finally {
    db.close();
  }
}

/**
 * Audit RAM and invoke existing pipeline-safe browser-janitor.ps1.
 */
export function shouldRecycleIdleChrome({ freeRamGb, wsMb, activePageCount = 0, recycleIdleChrome = true } = {}) {
  return Boolean(recycleIdleChrome && Number(freeRamGb) < 0.70 && Number(activePageCount) === 0 && Number(wsMb) >= 750);
}

/**
 * Clean stale tmp/browser caches, run browser-janitor, and recycle Chrome 9333 only when idle and severely bloated.
 */
export async function cleanupRam({ recycleIdleChrome = true, port = DEFAULT_CDP_PORT } = {}) {
  let janitorOut = '';
  try {
    janitorOut = execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(REPO_ROOT, 'scripts/browser-janitor.ps1')], {
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    }).trim();
  } catch (err) {
    janitorOut = 'janitor error: ' + err.message;
  }
  const tmpRemoved = rmContentsBestEffort(process.env.AUTOAPPLY_TMP_DIR || 'D:\\autoapply-tmp', { maxAgeMs: 60 * 60_000 });
  const cachesCleaned = cleanupBrowserCaches();
  let freeRamGb = Math.round((os.freemem() / 1073741824) * 100) / 100;
  let recycledChrome9333 = false;
  if (recycleIdleChrome && freeRamGb < 0.70) {
    try {
      const targets = await listTargets(port);
      const activePages = targets.filter((t) => t.type === 'page' && !/^(?:about:blank|chrome-extension:|devtools:|chrome:\/\/)/i.test(t.url || ''));
      if (activePages.length === 0) {
        const wsMbRaw = execFileSync('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-Command',
          "(Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | Where-Object { $_.CommandLine -match 'manual-cu-profile' } | Measure-Object -Property WorkingSetSize -Sum).Sum / 1MB",
        ], { encoding: 'utf8', timeout: 5000, windowsHide: true }).trim();
        const wsMb = Number(wsMbRaw || 0);
        if (shouldRecycleIdleChrome({ freeRamGb, wsMb, activePageCount: activePages.length, recycleIdleChrome })) {
          execFileSync('powershell.exe', [
            '-NoProfile', '-NonInteractive', '-Command',
            "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | Where-Object { $_.CommandLine -match 'manual-cu-profile' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
          ], { timeout: 6000, windowsHide: true });
          const launch = spawn(process.execPath, [path.join(__dirname, 'cu-launch2.mjs')], { cwd: REPO_ROOT, detached: true, windowsHide: true, stdio: 'ignore' });
          launch.unref();
          recycledChrome9333 = true;
          freeRamGb = Math.round((os.freemem() / 1073741824) * 100) / 100;
        }
      }
    } catch {}
  }
  try {
    const totalGb = Math.round((os.totalmem() / 1073741824) * 100) / 100;
    const usedPct = totalGb > 0 ? Math.round(((totalGb - freeRamGb) / totalGb) * 1000) / 10 : 0;
    const healthPath = path.join(REPO_ROOT, 'state/autoapply/ram-health.json');
    const tmpHealth = `${healthPath}.${process.pid}.tmp`;
    fs.mkdirSync(path.dirname(healthPath), { recursive: true });
    fs.writeFileSync(tmpHealth, JSON.stringify({
      timestamp: new Date().toISOString(),
      freeRamGb,
      totalRamGb: totalGb,
      usedRamPct: usedPct,
      status: freeRamGb < 0.8 || usedPct >= 95 ? 'CRITICAL_RAM_RECOVERY' : freeRamGb < 1.25 ? 'LOW_RAM' : 'HEALTHY',
      recommendedMaxLanes: freeRamGb < 1.5 ? 1 : 2,
      zombiesReapedLastSweep: 0,
      source: 'cu-cleanup',
    }, null, 2), 'utf8');
    fs.renameSync(tmpHealth, healthPath);
  } catch {}
  return { janitorOut, tmpRemoved, cachesCleaned, recycledChrome9333, freeRamGb };
}

/**
 * Safely recover verified-live, never-dispatched India/remote tech Greenhouse rows paused on SECURITY_CODE_GATE.
 */
export async function recoverVerifiedLiveGhOtpRows({ limit = 25, dryRun = false, retireNonFit = false, dbPath = DB_PATH } = {}) {
  if (!fs.existsSync(dbPath)) return { scanned: 0, liveRequeued: 0, closedRetired: 0, nonFitRetired: 0, skippedQ02OrFit: 0 };
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 15000;');
  let scanned = 0;
  let liveRequeued = 0;
  let closedRetired = 0;
  let nonFitRetired = 0;
  let skippedQ02OrFit = 0;
  const toProbe = [];
  const nonFitIds = [];

  try {
    const limitClause = retireNonFit ? '' : ' ORDER BY rowid DESC LIMIT 800';
    const rows = db.prepare(`SELECT id, normalized_url, last_error, payload FROM applications WHERE status = 'paused_for_review' AND last_error LIKE '%SECURITY_CODE_GATE%' AND (json_extract(payload, '$.receipt') IS NULL OR json_extract(payload, '$.receipt') = '')${limitClause}`).all();
    for (const r of rows) {
      let p = {};
      try { p = JSON.parse(r.payload || '{}'); } catch {}
      const sa = p.submissionAttempted === true && !String(p.submissionPhase || '').startsWith('q02_pre_submit');
      if (sa || p.receipt || p.submittedAt) { skippedQ02OrFit++; continue; }
      const title = String(p.title || '');
      const loc = String(p.location || '');
      const fit = evaluateCandidateJobFit({ company: p.company || '', title, location: loc, url: r.normalized_url, allowPlainRemote: true });
      if (!fit.allowed) {
        skippedQ02OrFit++;
        if (retireNonFit) nonFitIds.push(r.id);
        continue;
      }
      if (limit > 0) {
        toProbe.push({ id: r.id, url: r.normalized_url, title, company: p.company || '' });
        if (toProbe.length >= Math.max(limit * 3, 60)) break;
      }
    }

    const liveIds = [];
    const deadIds = [];
    for (let i = 0; i < toProbe.length; i += 8) {
      if (liveIds.length >= limit) break;
      const chunk = toProbe.slice(i, i + 8);
      const metas = await Promise.all(chunk.map(async (item) => ({ item, meta: await fetchAtsPostingMetadata(item.url, 4000) })));
      for (const m of metas) {
        scanned++;
        if (m.meta.live === false) deadIds.push(m.item.id);
        else if (m.meta.live === true && liveIds.length < limit) liveIds.push(m.item.id);
      }
    }

    if (!dryRun && (liveIds.length || deadIds.length || nonFitIds.length)) {
      db.exec('BEGIN IMMEDIATE');
      const closeStmt = db.prepare(`UPDATE applications SET status = 'skipped_closed', owner = NULL, expires = NULL, last_error = 'API_404_GH_OTP_SWEEP' WHERE id = ? AND status = 'paused_for_review' AND (json_extract(payload, '$.receipt') IS NULL OR json_extract(payload, '$.receipt') = '')`);
      const reqStmt = db.prepare(`UPDATE applications SET status = 'queued', owner = NULL, expires = NULL, last_error = NULL WHERE id = ? AND status = 'paused_for_review' AND (json_extract(payload, '$.receipt') IS NULL)`);
      const skipStmt = db.prepare(`UPDATE applications SET status = 'skipped', owner = NULL, expires = NULL, last_error = 'NON_FIT_GH_OTP_SWEEP' WHERE id = ? AND status = 'paused_for_review' AND (json_extract(payload, '$.receipt') IS NULL OR json_extract(payload, '$.receipt') = '')`);
      for (const id of deadIds) closedRetired += Number(closeStmt.run(id).changes || 0);
      for (const id of liveIds) liveRequeued += Number(reqStmt.run(id).changes || 0);
      for (const id of nonFitIds) nonFitRetired += Number(skipStmt.run(id).changes || 0);
      db.exec('COMMIT');
    } else {
      liveRequeued = liveIds.length;
      closedRetired = deadIds.length;
      nonFitRetired = nonFitIds.length;
    }
    return { dryRun, scanned, liveRequeued, closedRetired, nonFitRetired, skippedQ02OrFit };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  } finally {
    db.close();
  }
}

/**
 * Safely roll back historical non-applied q02_dispatch_sent rows that hold explicit pre-submit
 * client/captcha/428/geo block errors and zero receipt evidence, while keeping ambiguous submits locked.
 */
export function reconcileSafeQ02PreSubmitLimbo({ dryRun = false, dbPath = DB_PATH } = {}) {
  if (!fs.existsSync(dbPath)) return { scanned: 0, rolledBack: 0, retiredNonFit: 0, preservedAmbiguous: 0 };
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 15000;');
  const preSubmitErrRe = /^(?:SECURITY_CODE_GATE\b|CAPTCHA_AT_SUBMIT\b|captcha_deferred:|CAPTCHA needs browser review|CAPTCHA_WALL\b|SR_INTAKE_BLOCKED\b|Validation or field errors require review|\[CIRCUIT_BREAK:STEP_TIMEOUT_EXCEEDED\]|ineligible_jd_location|ineligible_role|geo_outside_workcountries|GEO_KNOCKOUT:|ROLE_MISMATCH:|NON_TECH\b|Ineligible role title\/level:|No application fields observed)/i;
  const preSubmitReasonRe = /^(?:PARKED_MISSING_FACT|PARKED_CAPTCHA|geo_outside_workcountries|form_blocker_school_or_multiselect)$/i;
  const ambiguousErrRe = /submit clicked|ambiguous_dispatch|a previous submit|worker lease|runner (?:interrupted|timed out)|setup timed out|timed out after|unconfirmed_cdp_post_unknown|browser page closed/i;
  const rejectStatusErrRe = /^(?:ineligible_jd_location|ineligible_role|geo_outside_workcountries|GEO_KNOCKOUT:|ROLE_MISMATCH:|NON_TECH\b|Ineligible role title\/level:|CAPTCHA_WALL \+ MISMATCH)/i;

  let scanned = 0;
  let rolledBack = 0;
  let retiredNonFit = 0;
  let preservedAmbiguous = 0;
  const toUpdate = [];

  try {
    const rows = db.prepare(`SELECT id, status, last_error, payload FROM applications WHERE status != 'applied' AND json_extract(payload, '$.submissionPhase') = 'q02_dispatch_sent'`).all();
    for (const r of rows) {
      scanned++;
      let p = {};
      try { p = JSON.parse(r.payload || '{}'); } catch {}
      if (p.receipt || p.submittedAt || p.appliedAt) { preservedAmbiguous++; continue; }
      const err = String(r.last_error || '').trim();
      const reason = String(p.reasonCode || p.reason || '').trim();
      if (ambiguousErrRe.test(err) || (!err && /q02_dispatch_unconfirmed|ambiguous/i.test(reason))) {
        preservedAmbiguous++;
        continue;
      }
      const isSafePreSubmit = preSubmitErrRe.test(err) || (!err && preSubmitReasonRe.test(reason)) || (!err && reason === 'geo_outside_workcountries');
      if (!isSafePreSubmit && !(reason === 'geo_outside_workcountries' && !ambiguousErrRe.test(err))) {
        preservedAmbiguous++;
        continue;
      }
      const retireToSkipped = r.status === 'paused_for_review' && (rejectStatusErrRe.test(err) || reason === 'geo_outside_workcountries');
      toUpdate.push({ id: r.id, nextStatus: retireToSkipped ? 'skipped' : r.status, retireToSkipped });
    }

    if (!dryRun && toUpdate.length) {
      db.exec('BEGIN IMMEDIATE');
      const updStmt = db.prepare(`UPDATE applications SET status = ?, owner = NULL, expires = NULL, payload = json_set(payload, '$.submissionAttempted', json('false'), '$.submissionPhase', 'q02_pre_submit_reconciled') WHERE id = ? AND status != 'applied'`);
      for (const u of toUpdate) {
        const ch = Number(updStmt.run(u.nextStatus, u.id).changes || 0);
        rolledBack += ch;
        if (u.retireToSkipped) retiredNonFit += ch;
      }
      db.exec('COMMIT');
    } else {
      rolledBack = toUpdate.length;
      retiredNonFit = toUpdate.filter((x) => x.retireToSkipped).length;
    }
    return { dryRun, scanned, rolledBack, retiredNonFit, preservedAmbiguous };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  } finally {
    db.close();
  }
}

const DEFAULT_QA_DB = path.join(REPO_ROOT, 'state/autoapply/qa-cache.sqlite');

/**
 * Strip heavy job description HTML/text and redundant duplicated keys from terminal skipped /
 * skipped_closed rows while preserving id, canonical_key, normalized_url, status, and minimal
 * metadata so dedup and audits stay intact. Never touches applied/submitted/queued/paused rows.
 */
export function pruneTerminalPayloads({ dbPath = DB_PATH, dryRun = false } = {}) {
  if (!fs.existsSync(dbPath)) return { skipped: true, reason: 'queue.sqlite missing' };
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 15000;');
  let scanned = 0;
  let pruned = 0;
  let bytesSaved = 0;
  try {
    const rows = db.prepare(`SELECT candidate_id, id, status, payload FROM applications WHERE status IN ('skipped', 'skipped_closed') AND json_valid(payload)`).all();
    const updStmt = db.prepare(`UPDATE applications SET payload = ? WHERE candidate_id = ? AND id = ? AND status IN ('skipped', 'skipped_closed')`);
    const updates = [];
    const nowIso = new Date().toISOString();
    for (const r of rows) {
      scanned++;
      const raw = String(r.payload || '');
      let p;
      try { p = JSON.parse(raw); } catch { continue; }
      if (p.receipt || p.submittedAt || p.appliedAt) continue;
      if (p.prunedAt && !p.description && !p.descriptionHtml && !p.jd && raw.length <= 280) continue;
      const minimal = {
        ...(p.company ? { company: String(p.company).slice(0, 80) } : {}),
        ...(p.title ? { title: String(p.title).slice(0, 120) } : {}),
        ...(p.reasonCode || p.reason ? { reasonCode: String(p.reasonCode || p.reason).slice(0, 60) } : {}),
        prunedAt: p.prunedAt || nowIso,
      };
      const next = JSON.stringify(minimal);
      if (next.length + 16 < raw.length) {
        bytesSaved += (raw.length - next.length);
        updates.push([next, r.candidate_id, r.id]);
      }
    }
    if (!dryRun && updates.length > 0) {
      for (let i = 0; i < updates.length; i += 2000) {
        const chunk = updates.slice(i, i + 2000);
        db.exec('BEGIN IMMEDIATE');
        try {
          for (const [next, cid, id] of chunk) {
            pruned += Number(updStmt.run(next, cid, id).changes || 0);
          }
          db.exec('COMMIT');
        } catch (err) {
          try { db.exec('ROLLBACK'); } catch {}
          throw err;
        }
      }
    } else {
      pruned = updates.length;
    }
    return { dryRun, scanned, pruned, mibSaved: Number((bytesSaved / 1048576).toFixed(2)) };
  } finally {
    db.close();
  }
}

/**
 * Periodic safe SQLite maintenance: checkpoint WAL, optionally prune terminal payloads,
 * LRU-bound qa-cache.sqlite (< maxQaDbMiB), and VACUUM only when idle and bloat threshold met.
 */
export function maintainSqlite({
  dbPath = DB_PATH,
  qaDbPath = DEFAULT_QA_DB,
  pruneTerminal = false,
  vacuum = false,
  forceVacuum = false,
  maxQaDbMiB = 15,
  maxQaRows = 5000,
  maxVecRows = 8000,
} = {}) {
  const result = { queue: null, qaCache: null };

  if (fs.existsSync(dbPath)) {
    const beforeBytes = fs.statSync(dbPath).size;
    let pruneInfo = null;
    if (pruneTerminal) pruneInfo = pruneTerminalPayloads({ dbPath });
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 15000;');
    try {
      const ckpt = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      const pageCount = Number(db.prepare('PRAGMA page_count').get()?.page_count || 0);
      const freelistCount = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count || 0);
      const freelistRatio = pageCount > 0 ? freelistCount / pageCount : 0;
      const nowMs = Date.now();
      const activeLeases = Number(db.prepare(`SELECT COUNT(*) AS n FROM applications WHERE owner IS NOT NULL AND expires IS NOT NULL AND CAST(expires AS INTEGER) > ?`).get(nowMs)?.n || 0);
      const applyingCount = Number(db.prepare(`SELECT COUNT(*) AS n FROM applications WHERE status = 'applying'`).get()?.n || 0);
      const idle = activeLeases === 0 && applyingCount === 0;
      const shouldVac = idle && (forceVacuum || (vacuum && freelistRatio >= 0.05) || freelistRatio >= 0.25);
      let vacuumed = false;
      if (shouldVac) {
        db.exec('VACUUM');
        db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
        vacuumed = true;
      }
      const integrity = String(db.prepare('PRAGMA quick_check').get()?.quick_check || 'unknown');
      const afterBytes = fs.statSync(dbPath).size;
      result.queue = {
        beforeMiB: Number((beforeBytes / 1048576).toFixed(2)),
        afterMiB: Number((afterBytes / 1048576).toFixed(2)),
        reclaimedMiB: Number(((beforeBytes - afterBytes) / 1048576).toFixed(2)),
        pageCount,
        freelistCount,
        freelistRatio: Number(freelistRatio.toFixed(3)),
        activeLeases,
        applyingCount,
        vacuumed,
        ckpt,
        integrity,
        pruneInfo,
      };
    } finally {
      db.close();
    }
  }

  if (fs.existsSync(qaDbPath)) {
    const beforeBytes = fs.statSync(qaDbPath).size;
    const qdb = new DatabaseSync(qaDbPath);
    qdb.exec('PRAGMA busy_timeout = 10000;');
    try {
      let qaDeleted = 0;
      let vecDeleted = 0;
      const tables = new Set(qdb.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all().map((r) => r.name));
      const overCapBytes = beforeBytes > maxQaDbMiB * 1048576;
      if (tables.has('qa_cache')) {
        const qaCount = Number(qdb.prepare('SELECT COUNT(*) AS n FROM qa_cache').get()?.n || 0);
        const target = overCapBytes ? Math.min(maxQaRows, Math.floor(qaCount * 0.75)) : maxQaRows;
        if (qaCount > target) {
          const drop = qaCount - target;
          qaDeleted = Number(qdb.prepare(`DELETE FROM qa_cache WHERE cache_key IN (SELECT cache_key FROM qa_cache ORDER BY hits ASC, last_hit_at ASC LIMIT ?)`).run(drop).changes || 0);
        }
      }
      if (tables.has('vec_cache')) {
        const vecCount = Number(qdb.prepare('SELECT COUNT(*) AS n FROM vec_cache').get()?.n || 0);
        const target = overCapBytes ? Math.min(maxVecRows, Math.floor(vecCount * 0.75)) : maxVecRows;
        if (vecCount > target) {
          const drop = vecCount - target;
          vecDeleted = Number(qdb.prepare(`DELETE FROM vec_cache WHERE rowid IN (SELECT rowid FROM vec_cache ORDER BY created_at ASC LIMIT ?)`).run(drop).changes || 0);
        }
      }
      qdb.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      let vacuumed = false;
      if (qaDeleted > 0 || vecDeleted > 0 || forceVacuum) {
        qdb.exec('VACUUM');
        qdb.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
        vacuumed = true;
      }
      const afterBytes = fs.statSync(qaDbPath).size;
      result.qaCache = {
        beforeMiB: Number((beforeBytes / 1048576).toFixed(2)),
        afterMiB: Number((afterBytes / 1048576).toFixed(2)),
        qaDeleted,
        vecDeleted,
        vacuumed,
      };
    } finally {
      qdb.close();
    }
  }

  return result;
}

if (process.argv[1] === __filename) {
  const args = process.argv.slice(2);
  const all = args.includes('--all');
  const probeIdx = args.indexOf('--probe-live');
  const probeLiveCount = probeIdx >= 0 ? Number(args[probeIdx + 1] || 30) : (all ? 30 : 0);
  const maxTabsIdx = args.indexOf('--max-tabs');
  const maxTabs = maxTabsIdx >= 0 ? Number(args[maxTabsIdx + 1] || 10) : 0;
  const portIdx = args.indexOf('--port');
  const explicitPort = portIdx >= 0 && args[portIdx + 1] ? Number(args[portIdx + 1]) : undefined;

  (async () => {
    const out = {};
    if (all || args.includes('--tabs')) {
      try { out.tabs = await cleanupTabs({ port: explicitPort, allJobs: args.includes('--all-jobs'), maxTabs }); }
      catch (err) { out.tabs = { error: err?.message || String(err) }; }
    }
    if (all || args.includes('--scratch')) {
      try { out.scratch = cleanupScratchFiles({ force: args.includes('--force') }); }
      catch (err) { out.scratch = { error: err?.message || String(err) }; }
    }
    if (args.includes('--reconcile-q02') || all) {
      try { out.q02Reconciled = reconcileSafeQ02PreSubmitLimbo({ dryRun: args.includes('--dry-run') }); }
      catch (err) { out.q02Reconciled = { error: err?.message || String(err) }; }
    }
    if (all || args.includes('--queue') || probeIdx >= 0 || args.includes('--semantic-titles')) {
      try { out.queue = await cleanupQueue({ probeLiveCount, semanticTitles: args.includes('--semantic-titles'), semanticOffline: !args.includes('--semantic-live') }); }
      catch (err) { out.queue = { error: err?.message || String(err) }; }
    }
    if (args.includes('--db-maint') || args.includes('--prune-terminal') || args.includes('--vacuum')) {
      try {
        out.dbMaint = maintainSqlite({
          pruneTerminal: args.includes('--prune-terminal'),
          vacuum: args.includes('--vacuum') || args.includes('--db-maint'),
          forceVacuum: args.includes('--vacuum'),
        });
      } catch (err) {
        out.dbMaint = { error: err?.message || String(err) };
      }
    }
    if (all || args.includes('--ram')) {
      try { out.ram = await cleanupRam(); }
      catch (err) { out.ram = { error: err?.message || String(err) }; }
    }
    const ghOtpIdx = args.indexOf('--recover-gh-otp');
    if (ghOtpIdx >= 0 || args.includes('--retire-nonfit-gh-otp')) {
      const ghLimit = ghOtpIdx >= 0 && args[ghOtpIdx + 1] && !args[ghOtpIdx + 1].startsWith('--') ? Number(args[ghOtpIdx + 1]) : (ghOtpIdx >= 0 ? 100 : 0);
      try { out.ghOtpRecovered = await recoverVerifiedLiveGhOtpRows({ limit: ghLimit, dryRun: args.includes('--dry-run'), retireNonFit: args.includes('--retire-nonfit-gh-otp') }); }
      catch (err) { out.ghOtpRecovered = { error: err?.message || String(err) }; }
    }
    if (!Object.keys(out).length) {
      console.log('Usage: node scratch/cu-cleanup.mjs [--all] [--tabs [--all-jobs] [--port N]] [--scratch [--force]] [--queue [--probe-live N] [--semantic-titles]] [--db-maint] [--prune-terminal] [--vacuum] [--reconcile-q02] [--recover-gh-otp [N]] [--retire-nonfit-gh-otp] [--ram]');
      process.exit(0);
    }
    console.log(JSON.stringify(out, null, 2));
    process.exit(0);
  })().catch((err) => {
    console.error('cu-cleanup error:', err.message);
    process.exit(1);
  });
}
