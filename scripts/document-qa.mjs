#!/usr/bin/env node
/**
 * scripts/document-qa.mjs
 * Documents every filled/planned application Q&A, cached LLM decision, and qaBank entry
 * into out/manual-cu/QA-DOCUMENTED.md with duplicate and suspicious-answer flags.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { runRetrospectiveQaAudit } from './audit-qa-retrospective.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

export const DEFAULT_PATHS = {
  fillsPath: path.join(REPO_ROOT, 'out/manual-cu/fills.jsonl'),
  qaWritesPath: path.join(REPO_ROOT, 'out/manual-cu/qa-cache-writes.jsonl'),
  qaDbPath: path.join(REPO_ROOT, 'state/autoapply/qa-cache.sqlite'),
  candidatePath: path.join(REPO_ROOT, 'state/autoapply/portal-review/candidate.json'),
  outMdPath: path.join(REPO_ROOT, 'out/manual-cu/QA-DOCUMENTED.md'),
};

function readJsonlSafe(filePath, limit = 1500) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  const out = [];
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {}
  }
  return out.slice(-limit);
}

function mdCell(v, maxLen = 140) {
  return String(v ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\|/g, '\\|')
    .trim()
    .slice(0, maxLen);
}

/** Generate comprehensive Q&A audit markdown + JSON summary across cache, fills, and qaBank. */
export function buildQaDocumentation(opts = {}) {
  const fillsPath = opts.fillsPath ?? DEFAULT_PATHS.fillsPath;
  const qaWritesPath = opts.qaWritesPath ?? DEFAULT_PATHS.qaWritesPath;
  const qaDbPath = opts.qaDbPath ?? DEFAULT_PATHS.qaDbPath;
  const candidatePath = opts.candidatePath ?? DEFAULT_PATHS.candidatePath;
  const outMdPath = opts.outMdPath ?? DEFAULT_PATHS.outMdPath;

  const fills = readJsonlSafe(fillsPath, 800);
  const qaWrites = readJsonlSafe(qaWritesPath, 1000);

  const cachedRows = [];
  if (qaDbPath && fs.existsSync(qaDbPath)) {
    let db;
    try {
      db = new DatabaseSync(qaDbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 3000;');
      const rows = db
        .prepare('SELECT cache_key, question, options_json, decision_json, provider, hits, last_hit_at FROM qa_cache ORDER BY hits DESC, last_hit_at DESC')
        .all();
      for (const r of rows) {
        let optsList = [];
        let dec = {};
        let answer = '';
        try {
          optsList = JSON.parse(r.options_json || '[]');
        } catch {}
        try {
          dec = JSON.parse(r.decision_json || '{}');
        } catch {}
        if (dec.action === 'select_indices') {
          answer = (dec.optionIndices || []).map((i) => optsList[i]).filter((x) => x !== undefined).join(', ');
        } else if (dec.action === 'fill_text') {
          answer = String(dec.textValue || '');
        } else {
          answer = String(dec.action || '');
        }
        cachedRows.push({
          cacheKey: String(r.cache_key || '').slice(0, 10),
          question: String(r.question || ''),
          options: optsList,
          answer,
          provider: String(r.provider || ''),
          hits: Number(r.hits || 0),
          lastHitAt: String(r.last_hit_at || ''),
        });
      }
    } catch {} finally {
      try { db?.close(); } catch {}
    }
  }

  let qaBank = {};
  if (candidatePath && fs.existsSync(candidatePath)) {
    try {
      const cand = JSON.parse(fs.readFileSync(candidatePath, 'utf8'));
      qaBank = cand?.qaBank && typeof cand.qaBank === 'object' ? cand.qaBank : {};
    } catch {}
  }

  // Flag duplicate long answers (>30 chars) shared across distinct normalized questions + suspicious answers
  const answerToQuestions = new Map();
  const anomalies = [];
  for (const r of cachedRows) {
    const ans = r.answer.trim();
    const ql = r.question.replace(/\s+/g, ' ').trim().toLowerCase();
    if (ans.length > 35 && !ans.startsWith('https://')) {
      if (!answerToQuestions.has(ans)) answerToQuestions.set(ans, new Set());
      answerToQuestions.get(ans).add(ql);
    }
    if (/no portfolio|no url|job application pipeline/i.test(ans)) {
      anomalies.push({ kind: 'SUSPECT_CACHE_VALUE', detail: `Q="${mdCell(r.question, 60)}" -> "${mdCell(ans, 60)}"` });
    }
  }
  const duplicateAnswers = [...answerToQuestions.entries()]
    .filter(([, qs]) => qs.size >= 2)
    .map(([ans, qs]) => ({ answer: ans, questionCount: qs.size }))
    .sort((a, b) => b.questionCount - a.questionCount);

  const retro = runRetrospectiveQaAudit({
    qaCacheDbPath: qaDbPath,
    fillsPath,
    candidatePath,
    fixCache: false,
  });

  const fillFailures = [];
  for (const run of fills.slice(-40)) {
    for (const item of run.items || []) {
      if (item.ok === false) {
        fillFailures.push({ at: run.at, company: run.company, ats: run.ats, label: item.label, reason: item.reason });
      }
    }
  }

  const lines = [];
  lines.push('# Jobscraper-next Documented Questions & Answers');
  lines.push('');
  lines.push(`- Updated: \`${new Date().toISOString()}\``);
  lines.push(`- Recorded form fill runs (\`fills.jsonl\`): **${fills.length}**`);
  lines.push(`- Cached LLM Q&As (\`qa-cache.sqlite\`): **${cachedRows.length}**`);
  lines.push(`- Recent LLM cache writes (\`qa-cache-writes.jsonl\`): **${qaWrites.length}**`);
  lines.push(`- Profile \`qaBank\` static pairs: **${Object.keys(qaBank).length}**`);
  lines.push(`- Flagged duplicate cached answers (>35 chars across >=2 distinct questions): **${duplicateAnswers.length}**`);
  lines.push(`- Retrospective unsafe/poisoned cache rows: **${retro.unsafeCacheRows}**`);
  lines.push(`- Retrospective suboptimal historical resume picks: **${retro.suboptimalResumeCount}/${retro.resumeAudits.length}**`);
  lines.push(`- Recent failed field fills: **${fillFailures.length}**`);
  lines.push('');

  lines.push('## 1. Anomaly & Duplicate Answer Audit');
  if (!anomalies.length && !duplicateAnswers.length && !fillFailures.length && !retro.unsafeDetails.length && !retro.fillIssues.length) {
    lines.push('- None flagged.');
  } else {
    for (const u of retro.unsafeDetails.slice(0, 20)) {
      lines.push(`- **[${u.reason} x${u.hits}]** Q="${mdCell(u.question, 60)}" -> \`${mdCell(u.answer, 50)}\` (\`${u.provider}\`)`);
    }
    for (const fi of retro.fillIssues.slice(-15)) {
      lines.push(`- **[RETRO_${fi.kind} ${mdCell(fi.title, 30)}]** Q="${mdCell(fi.label, 50)}" val=\`${mdCell(fi.value, 40)}\` (${mdCell(fi.reason, 40)})`);
    }
    for (const a of anomalies.slice(0, 20)) {
      lines.push(`- **[${a.kind}]** ${a.detail}`);
    }
    for (const d of duplicateAnswers.slice(0, 15)) {
      lines.push(`- **[SHARED_CACHE_ANSWER x${d.questionCount}]** \`${mdCell(d.answer, 95)}\``);
    }
    for (const f of fillFailures.slice(-20)) {
      lines.push(`- **[FILL_FAILED ${mdCell(f.company || f.ats, 24)}]** Q="${mdCell(f.label, 55)}" reason=\`${mdCell(f.reason, 70)}\``);
    }
  }
  lines.push('');

  lines.push('## 1b. Retrospective Resume Selection Audit (`fills.jsonl`)');
  if (!retro.resumeAudits.length) {
    lines.push('_No recorded resume selections yet._');
  } else {
    lines.push('| Title | Used PDF | Expected Best Verified PDF | Status |');
    lines.push('|---|---|---|---|');
    for (const ra of retro.resumeAudits.slice(-20).reverse()) {
      lines.push(`| ${mdCell(ra.title, 55)} | \`${ra.usedPdf || '-'}\` | \`${ra.expectedPdf || '-'}\` | \`${ra.status}\` |`);
    }
  }
  lines.push('');

  lines.push('## 2. Recent Application Fills (`fills.jsonl`, newest first)');
  if (!fills.length) {
    lines.push('_No recorded live fills yet since audit logger was wired._');
  } else {
    for (const run of fills.slice(-25).reverse()) {
      lines.push(`### ${mdCell(run.company || run.ats || 'job', 40)} (${mdCell(run.ats, 16)}) — \`${mdCell(run.rowId || run.url, 80)}\``);
      lines.push(`- At: \`${run.at}\` | filled=${run.filledCount ?? 0} failed=${run.failedCount ?? 0} submitted=${Boolean(run.submitted)} (${mdCell(run.submitReason || '', 40)})`);
      lines.push('');
      lines.push('| # | Question / Field | Options Sample | Answer / Planned | Rule | Source | OK |');
      lines.push('|---:|---|---|---|---|---|---|');
      for (const it of run.items || []) {
        const optsSample = Array.isArray(it.options) && it.options.length ? mdCell(it.options.slice(0, 5).join(' | '), 60) : '-';
        lines.push(`| ${it.index ?? ''} | ${mdCell(it.label, 65)} | ${optsSample} | ${mdCell(it.ok ? it.value : it.planned, 80)} | \`${mdCell(it.rule, 32)}\` | \`${mdCell(it.source, 20)}\` | ${it.ok ? 'YES' : 'FAIL: ' + mdCell(it.reason, 30)} |`);
      }
      lines.push('');
    }
  }

  lines.push('## 3. All Cached Q&As (`qa-cache.sqlite`, sorted by hits)');
  lines.push('');
  lines.push('| Hits | Question | Options | Saved Answer | Provider |');
  lines.push('|---:|---|---|---|---|');
  for (const r of cachedRows) {
    const optsTxt = r.options.length ? mdCell(r.options.slice(0, 6).join(' | '), 65) : '-';
    lines.push(`| ${r.hits} | ${mdCell(r.question, 75)} | ${optsTxt} | ${mdCell(r.answer, 95)} | \`${mdCell(r.provider, 24)}\` |`);
  }
  lines.push('');

  lines.push('## 4. Candidate `qaBank` Static Answers');
  lines.push('');
  lines.push('| Question | Saved Answer |');
  lines.push('|---|---|');
  for (const [q, a] of Object.entries(qaBank)) {
    lines.push(`| ${mdCell(q, 80)} | ${mdCell(a, 110)} |`);
  }
  lines.push('');

  if (outMdPath) {
    fs.mkdirSync(path.dirname(outMdPath), { recursive: true });
    fs.writeFileSync(outMdPath, lines.join('\n'), 'utf8');
  }

  return {
    outMdPath,
    fillsCount: fills.length,
    cachedCount: cachedRows.length,
    qaWritesCount: qaWrites.length,
    qaBankCount: Object.keys(qaBank).length,
    duplicateAnswersCount: duplicateAnswers.length,
    anomaliesCount: anomalies.length,
    unsafeCacheRows: retro.unsafeCacheRows,
    suboptimalResumeCount: retro.suboptimalResumeCount,
    recentFailuresCount: fillFailures.length,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  const summary = buildQaDocumentation();
  console.log(JSON.stringify(summary, null, 2));
}
