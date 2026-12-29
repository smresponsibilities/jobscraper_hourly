import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { loadCandidate, resolveField, selectVerifiedRoleResume } from '../scratch/lib/value-finder.mjs';
import { isQaCacheEntrySafe } from '../scratch/lib/llm-cache-bridge.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function extractCachedAnswerText(dec, opts) {
  if (!dec || typeof dec !== 'object') return '';
  if (dec.action === 'select_indices') {
    return (dec.optionIndices || [])
      .filter((i) => Number.isInteger(i) && i >= 0 && i < opts.length)
      .map((i) => String(opts[i] || '').trim())
      .filter(Boolean)
      .join(', ');
  }
  if (dec.action === 'fill_text') return String(dec.textValue || '').trim();
  return '';
}

function classifyPoisonReason(question, options, dec, todayIso) {
  if (!isQaCacheEntrySafe(question, options, dec)) {
    const ans = extractCachedAnswerText(dec, options).toLowerCase();
    if (/^(?:select\.{0,3}|choose\.{0,3}|please\s+select\b.*|--+|none\s+selected)$/i.test(ans)) return 'PLACEHOLDER_OPTION';
    if (/\b(?:what|which)\s+country\b.*\b(?:live|reside|located)\b/i.test(question) && !/\bindia\b/i.test(ans)) return 'WRONG_COUNTRY_RESIDENCE';
    if (/\b(?:ai\s+platforms?|ai-assisted|copilot|cursor|chatgpt|claude|api\s+integration|workflow\s+design|ai\s+evaluation|machine\s+learning\s+support|managing\s+linux\s+systems?)\b/i.test(question)) {
      return 'FALSE_NEGATIVE_AI_OR_CORE_SKILL';
    }
    if (/\b(?:target|desired|preferred|anticipated)\s+start\s+date\b/i.test(question) && /^\d{4}-\d{2}-\d{2}$/.test(ans) && ans < todayIso) {
      return 'PAST_TARGET_START_DATE';
    }
    return 'UNSAFE_CACHE_ENTRY';
  }
  const ql = String(question || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const ans = extractCachedAnswerText(dec, options).trim().toLowerCase();
  if (
    /\blegally\s+(?:eligible|authorized)\b.*\b(?:in|within|for)\s+(?:the\s+)?(?:u\.?\s*s\.?|united\s+states|usa|u\.k\.|united\s+kingdom|canada|australia|europe|germany|singapore)\b/i.test(ql) &&
    !/\bindia\b/i.test(ql) &&
    /^(?:yes|true)$/.test(ans)
  ) {
    return 'FOREIGN_AUTH_FALSE_YES';
  }
  return null;
}

/**
 * Retrospectively audit qa-cache.sqlite entries and fills.jsonl answers/resumes.
 */
export function runRetrospectiveQaAudit({
  qaCacheDbPath = path.join(REPO_ROOT, 'state/autoapply/qa-cache.sqlite'),
  fillsPath = path.join(REPO_ROOT, 'out/manual-cu/fills.jsonl'),
  candidatePath = path.join(REPO_ROOT, 'state/autoapply/portal-review/candidate.json'),
  fixCache = false,
} = {}) {
  const todayIso = new Date().toISOString().slice(0, 10);
  const candidate = loadCandidate(candidatePath);

  const unsafeDetails = [];
  let totalCacheRows = 0;
  let nowDeterministicCount = 0;
  let fixedDeletedCount = 0;

  if (qaCacheDbPath && fs.existsSync(qaCacheDbPath)) {
    const db = new DatabaseSync(qaCacheDbPath);
    try {
      const rows = db
        .prepare('SELECT cache_key, question, options_json, decision_json, provider, hits FROM qa_cache ORDER BY hits DESC')
        .all();
      totalCacheRows = rows.length;
      const toDelete = [];
      for (const r of rows) {
        let opts = [];
        let dec = null;
        try { opts = JSON.parse(r.options_json || '[]'); } catch { opts = []; }
        try { dec = JSON.parse(r.decision_json || '{}'); } catch { dec = null; }
        const ansText = extractCachedAnswerText(dec, opts);
        const poisonReason = classifyPoisonReason(r.question, opts, dec, todayIso);
        if (poisonReason) {
          unsafeDetails.push({
            cacheKey: String(r.cache_key).slice(0, 12),
            hits: r.hits,
            reason: poisonReason,
            question: String(r.question || '').replace(/\s+/g, ' ').slice(0, 90),
            answer: ansText.slice(0, 70),
            provider: r.provider,
          });
          toDelete.push(r.cache_key);
        }
        const det = resolveField(
          { label: r.question, options: opts, type: opts.length ? 'select' : 'text' },
          { company: '', title: 'Software Engineer', url: 'https://boards.greenhouse.io/audit/jobs/1' },
          candidate,
        );
        if (!det.abstained && det.source === 'deterministic') {
          nowDeterministicCount += 1;
        }
      }
      if (fixCache && toDelete.length) {
        const delStmt = db.prepare('DELETE FROM qa_cache WHERE cache_key = ?');
        db.exec('BEGIN');
        try {
          for (const k of toDelete) {
            const info = delStmt.run(k);
            fixedDeletedCount += Number(info?.changes || 0);
          }
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      }
    } finally {
      try { db.close(); } catch {}
    }
  }

  const fills = fillsPath && fs.existsSync(fillsPath)
    ? fs.readFileSync(fillsPath, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean)
    : [];

  const resumeAudits = [];
  const fillIssues = [];
  let suboptimalResumeCount = 0;

  for (const run of fills) {
    const title = String(run.title || '').replace(/^Job Application for\s+/i, '').trim();
    const resItem = (run.items || []).find((it) => it.rule === 'resume_pdf' || /^attach$|^resume$/i.test(String(it.label || '').trim()));
    const usedPdf = resItem ? path.basename(String(resItem.value || resItem.planned || '')) : null;
    const expectedPath = selectVerifiedRoleResume({ title, company: run.company || '', description: run.description || '' });
    const expectedPdf = expectedPath ? path.basename(expectedPath) : null;
    const suboptimal = Boolean(usedPdf && expectedPdf && usedPdf !== expectedPdf && /^(MASTER|GENERAL_SWE)\.pdf$/i.test(usedPdf));
    if (suboptimal) suboptimalResumeCount += 1;
    if (usedPdf || expectedPdf) {
      resumeAudits.push({
        at: run.at,
        title: title.slice(0, 75),
        usedPdf,
        expectedPdf,
        status: suboptimal ? 'SUBOPTIMAL_HISTORICAL' : 'OPTIMAL',
      });
    }

    for (const it of run.items || []) {
      const val = String(it.ok ? (it.value ?? '') : (it.planned ?? '')).trim();
      const q = String(it.label || '').replace(/\s+/g, ' ').trim();
      if (it.ok === false) {
        const rStr = String(it.reason || '');
        const commaMatch = rStr.match(/^value_not_retained:([\d,.\s]+)$/);
        if (commaMatch && /^[\d,.\s]+$/.test(val) && commaMatch[1].replace(/[,\s]/g, '') === val.replace(/[,\s]/g, '')) {
          continue;
        }
        fillIssues.push({ at: run.at, title: title.slice(0, 50), kind: 'FILL_FAILED', label: q.slice(0, 65), value: val.slice(0, 50), reason: it.reason || '' });
      } else if (/^select\.{0,3}$|^choose\.{0,3}$/i.test(val)) {
        fillIssues.push({ at: run.at, title: title.slice(0, 50), kind: 'PLACEHOLDER_VALUE', label: q.slice(0, 65), value: val, reason: 'Selected placeholder option' });
      } else if (/\b(?:target|desired|preferred|anticipated)\s+start\s+date\b/i.test(q) && /^\d{4}-\d{2}-\d{2}$/.test(val) && val < todayIso) {
        fillIssues.push({ at: run.at, title: title.slice(0, 50), kind: 'PAST_TARGET_DATE', label: q.slice(0, 65), value: val, reason: `Expected >= ${todayIso}` });
      } else if (/\bwhat\s+country\b.*\blive\b/i.test(q) && val && !/\bindia\b/i.test(val)) {
        fillIssues.push({ at: run.at, title: title.slice(0, 50), kind: 'WRONG_COUNTRY', label: q.slice(0, 65), value: val, reason: 'Expected India' });
      }
    }
  }

  return {
    totalCacheRows,
    unsafeCacheRows: unsafeDetails.length,
    fixedDeletedCount,
    nowDeterministicCount,
    unsafeDetails,
    fillRuns: fills.length,
    resumeAudits,
    suboptimalResumeCount,
    fillIssues,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  const fixCache = process.argv.includes('--fix-cache');
  const res = runRetrospectiveQaAudit({ fixCache });
  console.log(JSON.stringify(res, null, 2));
}
