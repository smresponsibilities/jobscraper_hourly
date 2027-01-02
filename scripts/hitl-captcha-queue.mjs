#!/usr/bin/env node
/**
 * scripts/hitl-captcha-queue.mjs
 * Sticky daily Human-in-the-Loop (HITL) CAPTCHA queue targeting >= 10 human-completed applications/day.
 *
 * Strictly human-operated: NEVER solves, clicks through, or bypasses any CAPTCHA.
 * Pre-fills non-CAPTCHA form fields via cu-fill.mjs (without auto-submit) and brings the tab
 * to the foreground so the user can solve the CAPTCHA manually, review, and click Submit.
 *
 * Usage:
 *   node scripts/hitl-captcha-queue.mjs --status
 *   node scripts/hitl-captcha-queue.mjs --next
 *   node scripts/hitl-captcha-queue.mjs --done <rowId>
 *   node scripts/hitl-captcha-queue.mjs --skip <rowId> [reason]
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { activateTab, DEFAULT_CDP_PORT, listTargets, openTab } from '../scratch/lib/cdp.mjs';
import { evaluateCandidateJobFit } from '../src/autoapply/fit-rules.mjs';
import { fetchAtsPostingMetadata } from '../scratch/lib/value-finder.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DB_PATH = path.join(REPO_ROOT, 'state/autoapply/portal-review/queue.sqlite');
const PROGRESS_PATH = path.join(REPO_ROOT, 'out/manual-cu/captcha-daily-progress.json');
const DAILY_TARGET = 10;

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function loadProgress() {
  const day = todayKey();
  try {
    if (fs.existsSync(PROGRESS_PATH)) {
      const p = JSON.parse(fs.readFileSync(PROGRESS_PATH, 'utf8'));
      if (p && p.day === day) return p;
    }
  } catch {}
  return { day, target: DAILY_TARGET, completedIds: [], skippedIds: [], currentRowId: null, updatedAt: new Date().toISOString() };
}

function saveProgress(p) {
  p.updatedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(PROGRESS_PATH), { recursive: true });
  fs.writeFileSync(PROGRESS_PATH, JSON.stringify(p, null, 2), 'utf8');
}

function getEligibleCaptchaRows(limit = 30) {
  const prog = loadProgress();
  const exclude = new Set([...(prog.completedIds || []), ...(prog.skippedIds || [])]);
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 5000;');
  try {
    const rows = db.prepare(`
      SELECT id, normalized_url, last_error, payload
      FROM applications
      WHERE status = 'paused_for_review'
        AND last_error LIKE '%CAPTCHA%'
        AND normalized_url NOT LIKE '%myworkdayjobs%'
        AND (json_extract(payload, '$.receipt') IS NULL OR json_extract(payload, '$.receipt') = '')
        AND json_extract(payload, '$.submittedAt') IS NULL
    `).all();
    const out = [];
    for (const r of rows) {
      if (exclude.has(r.id)) continue;
      let p = {};
      try { p = JSON.parse(r.payload || '{}'); } catch {}
      const sa = p.submissionAttempted === true && !String(p.submissionPhase || '').startsWith('q02_pre_submit');
      if (sa || p.receipt) continue;
      const fit = evaluateCandidateJobFit({
        company: p.company || '',
        title: String(p.title || ''),
        location: String(p.location || ''),
        url: r.normalized_url,
        allowPlainRemote: true,
      });
      if (!fit.allowed) continue;
      const ats = /greenhouse/i.test(r.normalized_url) ? 'greenhouse'
        : /lever\.co/i.test(r.normalized_url) ? 'lever'
        : /ashbyhq/i.test(r.normalized_url) ? 'ashby' : 'other';
      const atsBoost = ats === 'greenhouse' ? 500 : ats === 'lever' ? 400 : ats === 'ashby' ? 300 : 0;
      out.push({
        id: r.id,
        ats,
        company: String(p.company || ''),
        title: String(p.title || ''),
        location: String(p.location || ''),
        url: r.normalized_url,
        error: String(r.last_error || '').slice(0, 80),
        score: fit.priorityBonus + atsBoost,
      });
    }
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, limit);
  } finally {
    db.close();
  }
}

async function cmdStatus() {
  const prog = loadProgress();
  const pool = getEligibleCaptchaRows(10);
  const done = prog.completedIds.length;
  const remaining = Math.max(0, prog.target - done);
  console.log(JSON.stringify({
    day: prog.day,
    done,
    target: prog.target,
    remaining,
    goalMet: done >= prog.target,
    skippedToday: prog.skippedIds.length,
    currentRowId: prog.currentRowId,
    nextCandidates: pool.slice(0, 10),
  }, null, 2));
}

async function cmdNext() {
  const prog = loadProgress();
  const done = prog.completedIds.length;
  const pool = getEligibleCaptchaRows(25);
  let chosen = null;
  for (const cand of pool) {
    const meta = await fetchAtsPostingMetadata(cand.url, 4000).catch(() => ({ live: null }));
    if (meta.live === false) {
      const db = new DatabaseSync(DB_PATH);
      db.exec('PRAGMA busy_timeout = 5000;');
      db.prepare("UPDATE applications SET status='skipped_closed', owner=NULL, expires=NULL, last_error='HITL_API_404' WHERE id=? AND status='paused_for_review'").run(cand.id);
      db.close();
      continue;
    }
    chosen = cand;
    break;
  }
  if (!chosen) {
    console.log(JSON.stringify({ ok: false, reason: 'NO_LIVE_CAPTCHA_CANDIDATES', done, target: prog.target }));
    return;
  }
  prog.currentRowId = chosen.id;
  saveProgress(prog);

  const port = DEFAULT_CDP_PORT;
  const existing = await listTargets(port).catch(() => []);
  let tab = existing.find((t) => t.type === 'page' && t.url && t.url.includes(chosen.url.split('?')[0]));
  if (!tab) tab = await openTab(chosen.url, port);
  await activateTab(tab.id, port).catch(() => {});

  // Pre-fill safe fields ONLY (no --submit; human solves CAPTCHA and clicks Submit manually).
  let prefillNote = 'prefill_skipped';
  try {
    execFileSync(process.execPath, [path.join(REPO_ROOT, 'scratch/cu-fill.mjs'), '--target', tab.id, '--row-id', chosen.id], {
      cwd: REPO_ROOT,
      timeout: 35_000,
      stdio: 'pipe',
    });
    prefillNote = 'prefilled_ready_for_human_captcha';
  } catch {
    prefillNote = 'prefill_partial_review_manually';
  }

  console.log(JSON.stringify({
    ok: true,
    progress: `${done}/${prog.target} (remaining: ${Math.max(0, prog.target - done)})`,
    row: chosen,
    tabId: tab.id,
    prefillNote,
    instruction: 'Solve CAPTCHA manually in Chrome, review filled fields, click Submit, then run: node scripts/hitl-captcha-queue.mjs --done ' + chosen.id,
  }, null, 2));
}

function cmdDone(rowId) {
  if (!rowId) throw new Error('Row ID required: --done <rowId>');
  const prog = loadProgress();
  if (!prog.completedIds.includes(rowId)) prog.completedIds.push(rowId);
  if (prog.currentRowId === rowId) prog.currentRowId = null;
  saveProgress(prog);
  const done = prog.completedIds.length;
  console.log(JSON.stringify({
    ok: true,
    rowId,
    done,
    target: prog.target,
    remaining: Math.max(0, prog.target - done),
    goalMet: done >= prog.target,
  }, null, 2));
}

function cmdSkip(rowId, reason = 'HITL_SKIPPED') {
  if (!rowId) throw new Error('Row ID required: --skip <rowId> [reason]');
  const prog = loadProgress();
  if (!prog.skippedIds.includes(rowId)) prog.skippedIds.push(rowId);
  if (prog.currentRowId === rowId) prog.currentRowId = null;
  saveProgress(prog);
  console.log(JSON.stringify({ ok: true, skipped: rowId, reason, remaining: Math.max(0, prog.target - prog.completedIds.length) }, null, 2));
}

if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  if (args.includes('--next')) {
    cmdNext().catch((e) => { console.error(e.message); process.exit(1); });
  } else if (args.includes('--done')) {
    cmdDone(args[args.indexOf('--done') + 1]);
  } else if (args.includes('--skip')) {
    const i = args.indexOf('--skip');
    cmdSkip(args[i + 1], args[i + 2]);
  } else {
    cmdStatus().catch((e) => { console.error(e.message); process.exit(1); });
  }
}
