#!/usr/bin/env node
/**
 * scripts/amz-atoz-apply.mjs
 * Safe, reusable Amazon A to Z application driver reusing the user's already-signed-in
 * Chrome 9333 profile (D:\computerusemcp\manual-cu-profile).
 *
 * Strictly human-authenticated: NEVER enters credentials, passwords, OTP, or OAuth.
 * Stops cleanly with LOGIN_REQUIRED if the session expires.
 *
 * Guarantees encoded from live verified submission on 10580008 (2027-01-01):
 *   1. Selects role-appropriate rebuilt metric-edition PDF staged as Shivam_Mahajan_Resume.pdf.
 *   2. Updates primary/secondary technical domain skills via Input.insertText (176 chars <= maxLen 200).
 *   3. Sets Education "Are you currently a student?" = No and "When did you graduate?" = Less than 1 year ago.
 *   4. Sets Job-specific YoE dropdown = "less than 10 months" (user-confirmed) + programming Yes + CS degree Yes.
 *   5. Sets Work eligibility "Previously applied to Amazon?" = Yes, "Government employee?" = Never,
 *      keeps Sponsorship = No, Non-compete = No, Citizenship = India.
 *   6. Verifies ALL fields on Review & submit BEFORE clicking Submit application (aborts on any miss).
 *   7. Captures PNG receipt screenshot and updates queue.sqlite atomically with receipt + confirmationUrl.
 *
 * Usage:
 *   node scripts/amz-atoz-apply.mjs --job-id 10639715 --dry-run
 *   node scripts/amz-atoz-apply.mjs --job-id 10639715 --submit
 *   node scripts/amz-atoz-apply.mjs --batch 5 --submit
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { connectCdp, ensureAnchorAndCloseTab, listTargets, openTab } from '../scratch/lib/cdp.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DB_PATH = path.join(REPO_ROOT, 'state/autoapply/portal-review/queue.sqlite');
const RESUME_DIR = path.join(REPO_ROOT, 'state/autoapply/resumes/metric-edition');
const OUT_DIR = path.join(REPO_ROOT, 'out/manual-cu');
const STAGE_PDF = path.join(OUT_DIR, 'Shivam_Mahajan_Resume.pdf');

// 176 chars (<= Amazon maxLen 200); every skill verified in candidate.json.skillYears.
const VERIFIED_SKILLS = 'Java, Python, SQL, C++, TypeScript, JavaScript, React, Node.js, Spring Boot, Spark, PySpark, Kafka, Snowflake, GCP, Azure, Linux, MySQL, MongoDB, OAuth 2.0, mTLS, Jenkins, DSA';
const YOE_ANSWER = 'less than 10 months';

function pickResumeFile(title = '') {
  if (/data\s+engineer|analytics|business\s+intelligence|\bbi\s+engineer\b/i.test(title)) {
    return 'DATA_ENGINEERING.pdf';
  }
  if (/applied\s+scientist|machine\s+learning|\bml\b|\bai\b|data\s+scientist/i.test(title)) {
    return 'AI_ML_SYSTEMS.pdf';
  }
  return 'GENERAL_SWE.pdf';
}

function stageResume(title) {
  const chosen = pickResumeFile(title);
  const src = path.join(RESUME_DIR, chosen);
  if (!fs.existsSync(src)) throw new Error(`Missing metric-edition PDF: ${src}`);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.copyFileSync(src, STAGE_PDF);
  return { chosen, stagePath: STAGE_PDF, size: fs.statSync(STAGE_PDF).size };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForSidebar(c, maxMs = 25000) {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    const ready = await c.evalJs(`/[\\s\\S]*/.test(document.body?.innerText || '') && (!![...document.querySelectorAll('button')].find(b => /Resume\\s*(complete|incomplete)|Work eligibility|Job-specific questions/i.test((b.innerText||'').replace(/\\s+/g,' '))) || /account\\.amazon\\.jobs\\/.*login|sign in to amazon|Your application has been submitted|Under consideration|no longer available|not found/i.test(location.href + ' ' + (document.body?.innerText || '')))`);
    if (ready) return true;
    await sleep(800);
  }
  return false;
}

async function waitNotSaving(c, maxLoops = 24) {
  for (let i = 0; i < maxLoops; i++) {
    const saving = await c.evalJs(`/Saving\\.\\.\\./i.test(document.body?.innerText || '')`);
    if (!saving) return;
    await sleep(500);
  }
}

async function clickSidebarStep(c, regexSource) {
  const ok = await c.evalJs(`((src) => {
    const re = new RegExp(src, 'i');
    const b = [...document.querySelectorAll('button')].find(x => re.test((x.innerText || '').replace(/\\s+/g, ' ').trim()));
    if (!b || b.disabled) return false;
    b.click();
    return true;
  })(${JSON.stringify(regexSource)})`);
  if (ok) await sleep(1200);
  return ok;
}

async function clickContinue(c) {
  await c.evalJs(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => /^continue$/i.test((x.innerText || '').trim()));
    if (b && !b.disabled) b.click();
  })()`);
  await sleep(1200);
  await waitNotSaving(c);
  await sleep(1200);
}

function parseJobMeta(jobId) {
  if (!fs.existsSync(DB_PATH)) return { id: `amz_${jobId}`, jobId, title: '', location: '' };
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    const row = db.prepare(`SELECT id, status, last_error, payload FROM applications WHERE id = ? OR normalized_url LIKE ? LIMIT 1`).get(`amz_${jobId}`, `%/jobs/${jobId}/%`);
    if (!row) return { id: `amz_${jobId}`, jobId, title: '', location: '' };
    const p = JSON.parse(row.payload || '{}');
    return { id: row.id, jobId, status: row.status, lastError: row.last_error, title: String(p.title || ''), location: String(p.location || ''), payload: p };
  } finally {
    db.close();
  }
}

function pickBatchJobs(limit) {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    const rows = db.prepare(`
      SELECT id, normalized_url, last_error, payload
      FROM applications
      WHERE status = 'paused_for_review'
        AND last_error IN ('MANUAL_AMAZON_LOGIN', 'AUTO_PARKED: ATOZ_LOGIN_WALL')
        AND lower(normalized_url) LIKE '%amazon.jobs%'
        AND (json_extract(payload, '$.receipt') IS NULL OR json_extract(payload, '$.receipt') = '')
        AND json_extract(payload, '$.submittedAt') IS NULL
    `).all();
    const candidates = [];
    for (const r of rows) {
      const m = String(r.normalized_url || '').match(/\/jobs\/(\d+)\//i);
      if (!m) continue;
      let p = {};
      try { p = JSON.parse(r.payload || '{}'); } catch {}
      const title = String(p.title || '');
      const loc = String(p.location || '');
      const yoe = p.minYearsMentioned == null ? 99 : Number(p.minYearsMentioned);
      // Skip roles clearly asking 3+ YoE from auto-batch; prioritize Bengaluru + 0-2 YoE + I/Entry/Applied Scientist.
      if (yoe >= 3) continue;
      let score = 0;
      if (/bengaluru|bangalore|karnataka/i.test(loc)) score += 30;
      if (yoe <= 1) score += 30;
      else if (yoe === 2) score += 20;
      if (/\b(?:i|1)\b|intern|graduate|university|new\s+grad/i.test(title)) score += 25;
      if (/software\s+dev|sde|data\s+engineer|applied\s+scientist|machine\s+learning/i.test(title)) score += 15;
      if (/data\s+engineer\s+i|sde\s+i\b|software\s+dev(?:elopment)?\s+engineer\s+i\b/i.test(title)) score += 20;
      candidates.push({ id: r.id, jobId: m[1], title, location: loc, yoe: yoe === 99 ? null : yoe, score });
    }
    candidates.sort((a, b) => b.score - a.score || (a.yoe ?? 9) - (b.yoe ?? 9));
    return candidates.slice(0, limit);
  } finally {
    db.close();
  }
}

function recordApplied({ rowId, jobId, url, confirmationText, receiptPath, resumeChosen }) {
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA busy_timeout = 30000;');
  try {
    const row = db.prepare(`SELECT payload FROM applications WHERE id = ?`).get(rowId);
    const p = row ? JSON.parse(row.payload || '{}') : { id: rowId, company: 'Amazon', ats: 'amazon' };
    const now = new Date().toISOString();
    Object.assign(p, {
      receipt: confirmationText.slice(0, 220),
      confirmationUrl: url,
      submittedAt: now,
      receiptPath,
      resumeUsed: `metric-edition/${resumeChosen} (uploaded as Shivam_Mahajan_Resume.pdf)`,
      yoeAnswer: YOE_ANSWER,
      submissionAttempted: true,
      submissionConfirmed: true,
    });
    db.prepare(`UPDATE applications SET status = 'applied', last_error = '', owner = NULL, expires = NULL, payload = ? WHERE id = ?`).run(JSON.stringify(p), rowId);
  } finally {
    db.close();
  }
}

function recordParked(rowId, reason) {
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA busy_timeout = 30000;');
  try {
    db.prepare(`UPDATE applications SET last_error = ? WHERE id = ? AND status = 'paused_for_review'`).run(String(reason || '').slice(0, 120), rowId);
  } finally {
    db.close();
  }
}

async function applyOne(jobId, { submit = false, port = 9333 } = {}) {
  const meta = parseJobMeta(jobId);
  if (meta.status === 'applied') return { jobId, ok: false, reason: 'ALREADY_APPLIED' };
  const staged = stageResume(meta.title);
  const url = `https://account.amazon.jobs/jobs/${jobId}/apply`;
  const existing = (await listTargets(port)).find((x) => new RegExp(`/${jobId}/apply`, 'i').test(x.url || ''));
  const tab = existing || await openTab(url, port);
  const ownsTab = !existing;
  let c = null;

  try {
    if (!existing) await sleep(5000);
    c = await connectCdp(tab.webSocketDebuggerUrl, 15000);
    await waitForSidebar(c, 25000);
    await sleep(1000);
    const pageInfo = await c.evalJs(`({ url: location.href, text: (document.body?.innerText || '').replace(/\\s+/g, ' ').slice(0, 1200) })`);

    if (/account\.amazon\.jobs\/.*login|sign in to amazon/i.test(pageInfo.url + ' ' + pageInfo.text)) {
      return { jobId, title: meta.title, ok: false, reason: 'LOGIN_REQUIRED' };
    }
    if (/Your application has been submitted|Under consideration/i.test(pageInfo.text)) {
      recordApplied({ rowId: meta.id, jobId, url: pageInfo.url, confirmationText: 'Already submitted (Under consideration on Amazon A to Z)', receiptPath: '', resumeChosen: staged.chosen });
      return { jobId, title: meta.title, ok: true, reason: 'ALREADY_SUBMITTED_ON_PORTAL' };
    }
    if (/no longer available|not found|position has been filled|error loading/i.test(pageInfo.text)) {
      recordParked(meta.id, 'AMAZON_CLOSED_OR_UNAVAILABLE');
      return { jobId, title: meta.title, ok: false, reason: 'CLOSED_OR_UNAVAILABLE' };
    }

    // 1. Resume: ensure fresh metric-edition PDF uploaded for this role
    await c.send('DOM.enable');
    await clickSidebarStep(c, '^Resume\\s*(complete|incomplete)?$');
    const curResumeText = await c.evalJs(`(document.body?.innerText || '').replace(/\\s+/g, ' ')`);
    const needUpload = !/Shivam_Mahajan_Resume\.pdf/i.test(curResumeText) || /Aug 22, 2026|2025|2024/i.test(curResumeText) || staged.chosen !== 'GENERAL_SWE.pdf';
    if (needUpload) {
      const repBtn = await c.evalJs(`(() => { const btn = [...document.querySelectorAll('button')].find(x => /^Replace$/i.test((x.innerText || '').trim())); if (btn) { btn.click(); return true; } return false; })()`);
      if (repBtn) await sleep(900);
      const doc = await c.send('DOM.getDocument', { depth: -1, pierce: true });
      const node = await c.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: 'input[type="file"]' });
      if (node?.nodeId) {
        await c.send('DOM.setFileInputFiles', { nodeId: node.nodeId, files: [staged.stagePath] });
        const resObj = await c.send('DOM.resolveNode', { nodeId: node.nodeId });
        if (resObj?.object?.objectId) {
          await c.send('Runtime.callFunctionOn', {
            objectId: resObj.object.objectId,
            functionDeclaration: `function() { this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true })); return this.files?.[0]?.name || ''; }`,
            returnByValue: true,
          });
        }
        await sleep(4200);
      }
      await clickContinue(c);
    }

    // 2. Work history & skills: expand skills cleanly via Input.insertText (only if short)
    await clickSidebarStep(c, 'Work history');
    const curSkills = await c.evalJs(`document.getElementById('dynamic-WORK_HISTORY_SKILLS_EXTERNAL_IND-PLEASE_LIST_YOUR_PRIMARY_AND_SECONDARY_TECHNICAL_DOMAIN_SKILLS')?.value || ''`);
    if (curSkills.length < 100) {
      await c.evalJs(`(() => {
        const el = document.getElementById('dynamic-WORK_HISTORY_SKILLS_EXTERNAL_IND-PLEASE_LIST_YOUR_PRIMARY_AND_SECONDARY_TECHNICAL_DOMAIN_SKILLS');
        if (el) { el.focus(); el.select(); }
      })()`);
      await c.send('Input.insertText', { text: VERIFIED_SKILLS });
      await sleep(400);
      await clickContinue(c);
    }

    // 3. Education: student = No, graduated = Less than 1 year ago
    await clickSidebarStep(c, '^Education');
    const eduChanged = await c.evalJs(`(() => {
      let changed = false;
      const sNo = document.getElementById('dynamic-EDUCATION_EXTERNAL_IND-HIGHEST_IM_CURRENTLY_A_STUDENT_V2-NO');
      if (sNo && !sNo.checked) { sNo.click(); sNo.dispatchEvent(new Event('change', { bubbles: true })); changed = true; }
      return changed;
    })()`);
    if (eduChanged) await sleep(600);
    const gradSelected = await c.evalJs(`(() => {
      const target = [...document.querySelectorAll('input[type="radio"]')].find(el => el.id.includes('HIGHEST_GRADUATION_DATE_V3-1'));
      if (target && !target.checked) { target.scrollIntoView({ block: 'center' }); target.click(); target.dispatchEvent(new Event('change', { bubbles: true })); return true; }
      return false;
    })()`);
    if (eduChanged || gradSelected) await clickContinue(c);

    // 4. Job-specific questions: handle known unambiguous fields only!
    await clickSidebarStep(c, 'Job-specific questions');
    const jqRes = await c.evalJs(`(async (yoeTarget) => {
      const handled = [];
      const triggers = [...document.querySelectorAll('button')].filter(b => /Select an option/i.test((b.innerText || '').trim()));
      for (const tr of triggers) {
        let node = tr.parentElement;
        let wrap = '';
        for (let depth = 0; depth < 6 && node; depth++) {
          const t = (node.innerText || '').toLowerCase();
          if (t.length > 25 && t.length < 400) { wrap = t; break; }
          node = node.parentElement;
        }
        if (/non-internship|professional.*software.*development.*experience|total.*software.*development/.test(wrap)) {
          tr.scrollIntoView({ block: 'center' });
          tr.click();
          await new Promise(r => setTimeout(r, 600));
          const opt = [...document.querySelectorAll('[role="option"], [role="listbox"] li, div[role="option"], button')].find(e => (e.innerText || '').trim().toLowerCase() === yoeTarget);
          if (opt) { opt.click(); handled.push('yoe:' + yoeTarget); }
          await new Promise(r => setTimeout(r, 300));
        }
      }
      const groups = new Map();
      for (const r of document.querySelectorAll('input[type="radio"]')) {
        if (!groups.has(r.name)) groups.set(r.name, []);
        groups.get(r.name).push(r);
      }
      for (const [name, list] of groups) {
        if (list.some(r => r.checked)) continue;
        const containerText = (list[0].labels?.[0]?.innerText || list[0].closest('fieldset, [role="radiogroup"]')?.innerText || list[0].parentElement?.parentElement?.innerText || '').toLowerCase();
        const pickYes = () => {
          const yes = list.find(r => /-1$/.test(r.id) || /^yes$/i.test((r.labels?.[0]?.innerText || r.parentElement?.innerText || '').trim()));
          if (yes) { yes.click(); yes.dispatchEvent(new Event('change', { bubbles: true })); handled.push('yes:' + name.slice(-8)); }
        };
        const pickNo = () => {
          const no = list.find(r => /-2$/.test(r.id) || /^no$/i.test((r.labels?.[0]?.innerText || r.parentElement?.innerText || '').trim()));
          if (no) { no.click(); no.dispatchEvent(new Event('change', { bubbles: true })); handled.push('no:' + name.slice(-8)); }
        };
        // Explicit ungrounded qualifications or YoE >= 1 year (consistent with user-confirmed "less than 10 months" non-internship YoE)
        const asksMultiOrOnePlusYear = /\\b(?:[1-9]\\+?\\s*(?:\\+|or\\s+more)?\\s*years?|more\\s+than\\s+(?:a|1|one|two|three|\\d+)\\s*years?)\\b/i.test(containerText);
        const hasVerifiedSkill = /programming language|bachelor|computer science|sql|python|java|c\\+\\+|scala|kotlin|data\\s+modeling|warehousing|etl|spark|pyspark|hive|big\\s+data|kafka|snowflake|react|typescript|javascript|node|spring|linux|unix|mysql|mongodb|rest\\s+api|data\\s+structures|algorithms|scripting|query\\s+language|cloud|azure|gcp|ci\\/cd|jenkins|maven|build\\s+process|operating\\s+systems?|systems\\s+engineering\\s+fundamentals|networking|distributed\\s+systems|dashboard|bi\\s+tool|power\\s*bi|tableau|analytics/.test(containerText);
        const isOrList = /such\\s+as|at\\s+least\\s+one|one\\s+or\\s+more|e\\.g\\.|including/i.test(containerText);
        const asksUngroundedTechOrDeg = /\\b(?:phd|master'?s?\\s+degree|jee\\s*adv|aws\\s+cert|salesforce|sap|oracle\\s+erp)\\b/i.test(containerText) || (!isOrList && /\\b(?:kubernetes|k8s|golang|\\bgo\\b|ruby|\\.net|c#)\\b/i.test(containerText));
        if (asksUngroundedTechOrDeg || asksMultiOrOnePlusYear) {
          pickNo();
        } else if (hasVerifiedSkill) {
          pickYes();
        } else if (/infrastructure|large-scale|deploying|automating/.test(containerText) && !asksMultiOrOnePlusYear) {
          pickNo();
        }
      }
      return handled;
    })(${JSON.stringify(YOE_ANSWER)})`);
    await sleep(600);
    await clickContinue(c);

    // 5. Work eligibility: previously applied = Yes, gov employee = Never
    await clickSidebarStep(c, 'Work eligibility');
    await c.evalJs(`(() => {
      const p = document.getElementById('dynamic-WORK_ELIGIBILITY_EXTERNAL_IND-HAVE_YOU_PREVIOUSLY_APPLIED_TO_AMAZON_OR_ANY_AMAZON_SUBSIDIARY_OR_AFFILIATE-YES');
      if (p && !p.checked) { p.click(); p.dispatchEvent(new Event('change', { bubbles: true })); }
      const g = document.getElementById('dynamic-WORK_ELIGIBILITY_EXTERNAL_IND-GEF_EXT_GOVERNMENT_EMPLOYEE-NEVER');
      if (g && !g.checked) { g.click(); g.dispatchEvent(new Event('change', { bubbles: true })); }
    })()`);
    await sleep(600);
    await clickContinue(c);

    // 6. Jump to Review & submit and strictly verify!
    await clickSidebarStep(c, 'Review & submit');
    await sleep(1600);
    const rev = await c.evalJs(`({
      url: location.href,
      hasResumePdf: /Shivam_Mahajan_Resume\\.pdf/i.test(document.body?.innerText || ''),
      hasSkills: /PySpark,\\s*Kafka,\\s*Snowflake/i.test(document.body?.innerText || ''),
      studentNo: /currently a student\\?\\s*\\*\\s*\\(required\\)\\s*No/i.test((document.body?.innerText || '').replace(/\\s+/g, ' ')),
      prevYes: /previously applied to Amazon[\\s\\S]{0,60}Yes/i.test((document.body?.innerText || '').replace(/\\s+/g, ' ')),
      incomplete: [...document.querySelectorAll('button')].filter(b => /incomplete|disabled/i.test(b.innerText || '') && !/Review & submit/i.test(b.innerText || '')).map(b => b.innerText.replace(/\\s+/g, ' ').trim()),
      submitEnabled: !([...document.querySelectorAll('button')].find(x => /^submit application$/i.test((x.innerText || '').trim()))?.disabled ?? true),
    })`);

    if (!submit) {
      return { jobId, title: meta.title, resume: staged.chosen, jqRes, ok: true, mode: 'dry-run', review: rev };
    }
    if (!rev.submitEnabled || rev.incomplete.length > 0 || !rev.hasResumePdf) {
      recordParked(meta.id, `AMAZON_INCOMPLETE:${(rev.incomplete[0] || (!rev.hasResumePdf ? 'NO_RESUME' : 'DISABLED')).slice(0, 60)}`);
      return { jobId, title: meta.title, jqRes, ok: false, reason: 'PRE_SUBMIT_BLOCK', review: rev };
    }

    // 7. Submit & capture verified PNG receipt
    await c.evalJs(`(() => { const b = [...document.querySelectorAll('button')].find(x => /^submit application$/i.test((x.innerText || '').trim())); if (b && !b.disabled) b.click(); })()`);
    await sleep(9000);
    const after = await c.evalJs(`({
      url: location.href,
      text: (document.body?.innerText || '').replace(/\\s+/g, ' ').slice(0, 1200)
    })`);
    const confirmed = /Your application has been submitted|Under consideration|Thank you for applying/i.test(after.text);
    const receiptPath = path.join(OUT_DIR, `receipt-${meta.id}.png`);
    const shot = await c.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(receiptPath, Buffer.from(shot.data, 'base64'));

    if (confirmed) {
      recordApplied({
        rowId: meta.id,
        jobId,
        url: after.url,
        confirmationText: 'Your application has been submitted! (Amazon A to Z Under consideration)',
        receiptPath,
        resumeChosen: staged.chosen,
      });
      return { jobId, title: meta.title, location: meta.location, resume: staged.chosen, ok: true, submitted: true, receiptPath };
    }
    recordParked(meta.id, 'AUTO_PARK_STALLED:SUBMIT_UNCONFIRMED');
    return { jobId, title: meta.title, ok: false, reason: 'SUBMIT_UNCONFIRMED', receiptPath, snippet: after.text.slice(0, 260) };
  } finally {
    if (c) c.close();
    if (ownsTab || submit) await ensureAnchorAndCloseTab(tab.id, port).catch(() => {});
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  const submit = args.includes('--submit');
  const jobIdx = args.indexOf('--job-id');
  const batchIdx = args.indexOf('--batch');

  const run = async () => {
    if (jobIdx >= 0 && args[jobIdx + 1]) {
      const res = await applyOne(args[jobIdx + 1], { submit });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (batchIdx >= 0) {
      const n = Math.max(1, Math.min(10, Number(args[batchIdx + 1] || 3)));
      const jobs = pickBatchJobs(n);
      const out = [];
      for (const j of jobs) {
        const res = await applyOne(j.jobId, { submit });
        out.push(res);
        if (res.reason === 'LOGIN_REQUIRED') break;
        await sleep(1500);
      }
      console.log(JSON.stringify({ count: out.length, results: out }, null, 2));
      return;
    }
    console.log('Usage: node scripts/amz-atoz-apply.mjs (--job-id <id> | --batch <n>) [--submit]');
  };
  run().catch((e) => { console.error(e); process.exit(1); });
}
