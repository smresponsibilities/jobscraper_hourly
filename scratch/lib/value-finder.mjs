import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveWithLlmAndCache } from './llm-cache-bridge.mjs';
import { classifyQuestionIntentsBatch, classifyRoleArchetypesBatch, dotCosine, embedTextsCached, isVagueGenericLabel, pickBestRoleArchetypeSync, resolveGroundedMultiCheckbox } from './semantic-router.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, '../..');
export const DEFAULT_CANDIDATE_PATH = path.join(REPO_ROOT, 'state/autoapply/portal-review/candidate.json');

let _cachedCandidate = null;
let _cachedIndex = null;
const _atsContextCache = new Map();

/**
 * Load candidate.json once and normalize helper lookups.
 */
export function loadCandidate(candidatePath = DEFAULT_CANDIDATE_PATH) {
  if (!candidatePath || candidatePath === DEFAULT_CANDIDATE_PATH) {
    if (_cachedCandidate) return _cachedCandidate;
  }
  const raw = JSON.parse(fs.readFileSync(candidatePath, 'utf8'));
  if (!candidatePath || candidatePath === DEFAULT_CANDIDATE_PATH) {
    _cachedCandidate = raw;
    _cachedIndex = null;
  }
  return raw;
}

const METRIC_EDITION_DIR = path.join(REPO_ROOT, 'state/autoapply/resumes/metric-edition');

const ARCHETYPE_MATRIX = {
  DATA_ENGINEERING: ['data engineer', 'data engineering', 'pyspark', 'apache spark', 'spark', 'snowflake', 'etl', 'data warehouse', 'hive', 'olap', 'clickhouse', 'data pipeline', 'data pipelines', 'airflow', 'databricks', 'dbt', 'kafka', 'quant developer', 'quantitative developer', 'analytics engineer', 'big data'],
  AI_ML_SYSTEMS: ['ml engineer', 'machine learning', 'deep learning', 'tensorflow', 'pytorch', 'scikit-learn', 'xgboost', 'llm', 'genai', 'rag', 'nlp', 'ai engineer', 'ai developer', 'ai/ml', 'applied ai', 'agentic ai', 'ai agent', 'ai builder', 'ai deployment', 'ai product', 'ai researcher', 'mlops', 'fine-tuning', 'ml alpha', 'alpha research', 'quantitative researcher', 'quant researcher', 'quant research', 'quantitative research', 'research development', 'quantitative', 'quant', 'deep researcher', 'research scientist'],
  DEVOPS_CLOUD_PLATFORM: ['devops', 'sre', 'site reliability', 'kubernetes', 'k8s', 'terraform', 'docker', 'ci/cd', 'jenkins', 'aws', 'cloud engineer', 'platform engineer', 'prometheus', 'grafana', 'security engineer', 'application security', 'appsec', 'cloud security', 'infosec', 'devsecops', 'cybersecurity', 'security'],
  FULLSTACK_REACT: ['fullstack', 'react', 'next.js', 'nextjs', 'typescript', 'frontend', 'front-end', 'front end', 'full stack', 'full-stack', 'node.js', 'html5', 'css3', 'redux', 'tailwind', 'websocket'],
  SYSTEMS_LOWLEVEL: ['c++', 'c99', 'rust', 'webassembly', 'wasm', 'embedded', 'kernel', 'systems programming', 'low-level', 'low latency', 'low-latency', 'hpc', 'multithreading', 'posix', 'simd'],
  BACKEND_DISTRIBUTED: ['java', 'spring boot', 'kafka', 'microservices', 'rest api', 'distributed systems', 'golang', 'postgresql', 'redis', 'oauth', 'mtls', 'rbac', 'backend', 'back-end', 'back end', 'bpa', 'automation', 'workflow', 'python', 'api', 'risk technology', 'business systems'],
  GENERAL_SWE: ['software engineer', 'software developer', 'sde', 'developer', 'data structures', 'algorithms', 'object oriented', 'git', 'qa', 'sdet', 'test engineer'],
};

function verifyMetricPair(pdfPath, hashes) {
  if (!hashes || !fs.existsSync(pdfPath)) return false;
  const docxPath = pdfPath.replace(/\.pdf$/i, '.docx');
  if (!fs.existsSync(docxPath)) return false;
  try {
    return [pdfPath, docxPath].every((file) =>
      crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') === hashes[path.basename(file)]
    );
  } catch {
    return false;
  }
}

/**
 * Select the SHA-256 verified metric-edition role resume matching job title/JD, falling back to MASTER or candidate.json default.
 */
export function selectVerifiedRoleResume(context = {}, editionDir = METRIC_EDITION_DIR) {
  const manifestPath = path.join(editionDir, 'verified.json');
  if (!fs.existsSync(manifestPath)) return null;
  let hashes = null;
  try { hashes = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch { return null; }
  const title = String(context?.title || '').toLowerCase();
  const full = `${title} ${String(context?.description || '').toLowerCase()}`;
  let role = 'GENERAL_SWE';
  if (/\bandroid\b/i.test(title) || (!title.trim() && /jetpack compose/i.test(full))) {
    role = 'ANDROID';
  } else {
    let bestScore = 0;
    let bestArch = 'GENERAL_SWE';
    for (const [arch, kws] of Object.entries(ARCHETYPE_MATRIX)) {
      const hasKw = (hay, kw) => {
        const esc = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`(?:^|[^a-z0-9])${esc}(?:$|[^a-z0-9])`, 'i').test(hay);
      };
      const hits = kws.filter((k) => hasKw(full, k)).length;
      const tHits = kws.filter((k) => hasKw(title, k)).length;
      const score = hits * 10 + tHits * 20;
      if (score > bestScore) { bestScore = score; bestArch = arch; }
    }
    if (bestScore > 0) {
      role = bestArch;
    } else {
      const semRole = pickBestRoleArchetypeSync(context);
      if (semRole?.role && semRole.score >= 0.22) role = semRole.role;
    }
  }
  for (const name of new Set([role, 'GENERAL_SWE', 'MASTER'])) {
    const pdf = path.join(editionDir, `${name}.pdf`);
    if (verifyMetricPair(pdf, hashes)) return pdf;
  }
  return null;
}

/**
 * Resolve absolute path to candidate resume PDF on disk (preferring SHA-256 verified role edition when available).
 */
export function getResumePath(candidate = loadCandidate(), context = {}) {
  const rolePdf = selectVerifiedRoleResume(context);
  if (rolePdf) return rolePdf;
  const rel = candidate?.documents?.resume || 'resume-current.pdf';
  const candidates = [
    path.isAbsolute(rel) ? rel : path.join(REPO_ROOT, 'state/autoapply/portal-review', rel),
    path.join(REPO_ROOT, rel),
    path.join(REPO_ROOT, 'state/autoapply/portal-review/resume-current.pdf'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return candidates[0];
}

export function normalizeText(str) {
  return String(str || '')
    .normalize('NFKC')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

export function cleanQuestionText(str) {
  return normalizeText(str)
    .toLowerCase()
    .replace(/[*†]+/g, ' ')
    .replace(/\((required|optional)\)/gi, ' ')
    .replace(/[^a-z0-9+%#/.\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const STOPWORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'do', 'does', 'did', 'have', 'has', 'had', 'will', 'would', 'shall', 'should',
  'can', 'could', 'may', 'might', 'must', 'you', 'your', 'yours', 'for', 'of',
  'in', 'on', 'at', 'to', 'from', 'with', 'by', 'or', 'and', 'if', 'please',
  'this', 'that', 'these', 'those', 'any', 'what', 'which', 'how', 'when',
]);

export function tokenize(str, dropStopwords = true) {
  const words = cleanQuestionText(str)
    .replace(/[^a-z0-9+.#]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  return dropStopwords ? words.filter((w) => !STOPWORDS.has(w)) : words;
}

function char3Grams(str) {
  const s = ` ${cleanQuestionText(str)} `;
  const map = new Map();
  for (let i = 0; i <= s.length - 3; i++) {
    const g = s.slice(i, i + 3);
    map.set(g, (map.get(g) || 0) + 1);
  }
  return map;
}

function cosineMaps(a, b) {
  if (!a.size || !b.size) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (const [, va] of a) na += va * va;
  for (const [, vb] of b) nb += vb * vb;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const [k, vs] of small) {
    const vb = big.get(k);
    if (vb) dot += vs * vb;
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

/**
 * Build fast in-memory BM25 + char-3gram retrieval index over candidate.qaBank and global candidate.answers.
 */
function ensureRetrievalIndex(candidate = loadCandidate()) {
  if (_cachedIndex) return _cachedIndex;

  const docs = [];
  if (candidate?.qaBank && typeof candidate.qaBank === 'object') {
    for (const [q, a] of Object.entries(candidate.qaBank)) {
      if (a === undefined || a === null || String(a).trim() === '') continue;
      const tokens = tokenize(q, true);
      docs.push({
        question: q,
        normQ: cleanQuestionText(q),
        value: a,
        source: 'qaBank',
        scope: 'GLOBAL',
        employerKey: '',
        tokens,
        grams: char3Grams(q),
      });
    }
  }
  if (Array.isArray(candidate?.answers)) {
    for (const item of candidate.answers) {
      if (!item?.question || item.value === undefined || item.value === null) continue;
      docs.push({
        question: item.question,
        normQ: cleanQuestionText(item.question),
        value: item.value,
        source: 'answers',
        scope: item.scope || 'GLOBAL',
        employerKey: String(item.employerKey || '').toLowerCase(),
        tokens: tokenize(item.question, true),
        grams: char3Grams(item.question),
      });
    }
  }

  const df = new Map();
  let totalLen = 0;
  for (const d of docs) {
    totalLen += d.tokens.length;
    for (const t of new Set(d.tokens)) {
      df.set(t, (df.get(t) || 0) + 1);
    }
  }
  const avgLen = docs.length ? totalLen / docs.length : 1;
  _cachedIndex = { docs, df, N: docs.length, avgLen };
  return _cachedIndex;
}

/**
 * Retrieve top matching Q&A entries using hybrid BM25 + char-3gram RRF + cosine similarity.
 */
export function retrieveQaMatches(query, { employerKey = '', limit = 5 } = {}, candidate = loadCandidate()) {
  if (isVagueGenericLabel(query)) return [];
  const { docs, df, N, avgLen } = ensureRetrievalIndex(candidate);
  const qNorm = cleanQuestionText(query);
  const qTokens = tokenize(query, true);
  const qGrams = char3Grams(query);
  if (!qNorm) return [];

  const empLower = String(employerKey || '').toLowerCase();
  const k1 = 1.5;
  const b = 0.75;

  const scored = [];
  const qMentionsFather = /\bfather\b/.test(qNorm);
  for (let i = 0; i < docs.length; i++) {
    const d = docs[i];
    if (d.scope === 'EMPLOYER_SCOPED' && d.employerKey && empLower && d.employerKey !== empLower) {
      continue;
    }
    if (!qMentionsFather && /\bfather\b/.test(d.normQ)) {
      continue;
    }
    if (d.normQ === qNorm) {
      const empBoost = d.employerKey && d.employerKey === empLower ? 1.05 : 1.0;
      scored.push({ doc: d, bm25: 99, cos: 1, combined: empBoost, exact: true });
      continue;
    }
    let bm25 = 0;
    if (qTokens.length && d.tokens.length) {
      const tfMap = new Map();
      for (const t of d.tokens) tfMap.set(t, (tfMap.get(t) || 0) + 1);
      for (const qt of qTokens) {
        const tf = tfMap.get(qt) || 0;
        if (!tf) continue;
        const idf = Math.log(1 + (N - (df.get(qt) || 0) + 0.5) / ((df.get(qt) || 0) + 0.5));
        bm25 += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (d.tokens.length / avgLen))));
      }
    }
    const cos = cosineMaps(qGrams, d.grams);
    if (bm25 <= 0 && cos < 0.35) continue;
    scored.push({ doc: d, bm25, cos, combined: 0, exact: false });
  }

  const exacts = scored.filter((x) => x.exact);
  if (exacts.length) {
    exacts.sort((a, b2) => b2.combined - a.combined);
    return exacts.slice(0, limit).map((x) => ({
      question: x.doc.question,
      value: x.doc.value,
      source: x.doc.source,
      score: Math.min(1, x.combined),
    }));
  }

  const byBm25 = [...scored].sort((a, b2) => b2.bm25 - a.bm25);
  const byCos = [...scored].sort((a, b2) => b2.cos - a.cos);
  const rrfMap = new Map();
  byBm25.forEach((item, rank) => rrfMap.set(item, (rrfMap.get(item) || 0) + 1 / (30 + rank)));
  byCos.forEach((item, rank) => rrfMap.set(item, (rrfMap.get(item) || 0) + 1 / (30 + rank)));

  const maxRrf = 2 / 30;
  for (const item of scored) {
    const rrfNorm = (rrfMap.get(item) || 0) / maxRrf;
    const overlap = qTokens.length
      ? qTokens.filter((t) => item.doc.tokens.includes(t)).length / Math.max(1, qTokens.length)
      : 0;
    item.combined = 0.5 * item.cos + 0.25 * rrfNorm + 0.25 * overlap;
    if (item.doc.employerKey && empLower && item.doc.employerKey === empLower) {
      item.combined = Math.min(0.99, item.combined + 0.08);
    }
  }
  scored.sort((a, b2) => b2.combined - a.combined);
  return scored.slice(0, limit).map((x) => ({
    question: x.doc.question,
    value: x.doc.value,
    source: x.doc.source,
    score: Number(x.combined.toFixed(3)),
  }));
}

/**
 * Derive ATS provider, board slug, jobId, and canonical employerKey from a URL.
 */
export function parseAtsUrl(rawUrl) {
  const url = String(rawUrl || '').trim();
  let u;
  try { u = new URL(url); } catch { return { ats: 'other', slug: '', jobId: '', employerKey: '', url }; }
  const host = u.hostname.toLowerCase();
  const parts = u.pathname.split('/').filter(Boolean);

  if (host.includes('greenhouse.io')) {
    if (parts[0] === 'embed' && parts[1] === 'job_app') {
      const slug = String(u.searchParams.get('for') || '').trim().toLowerCase();
      const jobId = String(u.searchParams.get('token') || u.searchParams.get('gh_jid') || '').trim();
      return { ats: 'greenhouse', slug, jobId, employerKey: slug ? `greenhouse:${slug}` : 'greenhouse', url };
    }
    const slug = (parts[0] || '').toLowerCase();
    const jIdx = parts.indexOf('jobs');
    const jobId = jIdx >= 0 ? (parts[jIdx + 1] || '') : u.searchParams.get('gh_jid') || u.searchParams.get('token') || '';
    return { ats: 'greenhouse', slug, jobId, employerKey: `greenhouse:${slug}`, url };
  }
  if (host.includes('ashbyhq.com')) {
    const slug = (parts[0] || '').toLowerCase();
    const jobId = parts[1] && parts[1] !== 'application' ? parts[1] : '';
    return { ats: 'ashby', slug, jobId, employerKey: `ashby:${slug}`, url };
  }
  if (host.includes('lever.co')) {
    const slug = (parts[0] || '').toLowerCase();
    const jobId = parts[1] && parts[1] !== 'apply' ? parts[1] : '';
    return { ats: 'lever', slug, jobId, employerKey: `lever:${slug}`, url };
  }
  if (host.includes('smartrecruiters.com')) {
    if (parts[0] === 'oneclick-ui' && parts[1] === 'company' && parts[2]) {
      const slug = parts[2].toLowerCase();
      const pubIdx = parts.indexOf('publication');
      const jobId = pubIdx >= 0 ? (parts[pubIdx + 1] || '') : '';
      return { ats: 'smartrecruiters', slug, jobId, employerKey: `smartrecruiters:${slug}`, url };
    }
    const slug = (parts[0] || '').toLowerCase();
    const jobId = parts[1] || '';
    return { ats: 'smartrecruiters', slug, jobId, employerKey: `smartrecruiters:${slug}`, url };
  }
  if (host.endsWith('.breezy.hr')) {
    const slug = host.replace(/\.breezy\.hr$/, '');
    const pIdx = parts.indexOf('p');
    const jobId = pIdx >= 0 ? parts[pIdx + 1] : '';
    return { ats: 'breezy', slug, jobId, employerKey: `breezy:${slug}`, url };
  }
  if (host.includes('myworkdayjobs.com') || host.includes('myworkdaysite.com')) {
    const slug = host.split('.')[0].toLowerCase();
    return { ats: 'workday', slug, jobId: parts[parts.length - 1] || '', employerKey: `workday:${slug}`, url };
  }
  if (host.includes('teamtailor.com')) {
    const slug = host.split('.')[0].toLowerCase();
    const jIdx = parts.indexOf('jobs');
    return { ats: 'teamtailor', slug, jobId: jIdx >= 0 ? (parts[jIdx + 1] || '') : (parts[0] || ''), employerKey: `teamtailor:${slug}`, url };
  }
  if (host.includes('recruitee.com')) {
    const slug = host.split('.')[0].toLowerCase();
    const oIdx = parts.indexOf('o');
    const rawId = oIdx >= 0 ? (parts[oIdx + 1] || '') : '';
    const jobId = rawId && !/^(?:applied|new|c|thanks|confirmation|success)$/i.test(rawId) ? rawId : '';
    return { ats: 'recruitee', slug, jobId, employerKey: `recruitee:${slug}`, url };
  }
  if (host.includes('workable.com')) {
    const slug = (parts[0] || '').toLowerCase();
    const jIdx = parts.indexOf('j');
    const rawId = jIdx >= 0 ? (parts[jIdx + 1] || '') : '';
    const jobId = rawId && !/^(?:apply|applied|thanks|confirmation)$/i.test(rawId) ? rawId : '';
    return { ats: 'workable', slug, jobId, employerKey: `workable:${slug}`, url };
  }
  if (host.includes('icims.com')) {
    const slug = host.split('.')[0].toLowerCase();
    const jIdx = parts.indexOf('jobs');
    return { ats: 'icims', slug, jobId: jIdx >= 0 ? (parts[jIdx + 1] || '') : '', employerKey: `icims:${slug}`, url };
  }
  if (/(^|\.)amazon\.jobs$/.test(host)) {
    const jIdx = parts.indexOf('jobs');
    const jobId = jIdx >= 0 ? (parts[jIdx + 1] || '') : '';
    return { ats: 'amazon', slug: 'amazon', jobId, employerKey: 'amazon', url };
  }
  // Recruitee-hosted custom career domains (e.g. careers.flextrade.com/o/<slug>):
  // the leading single-letter /o/ path segment is Recruitee's job URL signature.
  if (parts[0] === 'o' && parts.length >= 2 && !/www\.|jobs\.|careers\.(google|microsoft)\b/.test(host)) {
    const slug = host.replace(/^www\.|^careers\./, '').split('.')[0].toLowerCase();
    return { ats: 'recruitee', slug, jobId: parts[1] || '', employerKey: `recruitee:${slug}`, url };
  }
  return { ats: 'other', slug: host, jobId: '', employerKey: host, url };
}

function extractHtmlTitle(html) {
  const decode = (s) => String(s || '')
    .replace(/&amp;/gi, '&')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
  const m = String(html || '').match(/<title[^>]*>([\s\S]*?)<\/title>/i)
    || String(html || '').match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i);
  return m ? decode(m[1]) : '';
}

function stripHtmlScriptsAndStyles(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Fetch public ATS JSON schema / posting metadata to enrich question/location resolution.
 */
export async function fetchAtsPostingMetadata(rawUrl, timeoutMs = 5000) {
  const parsed = parseAtsUrl(rawUrl);
  if (_atsContextCache.has(parsed.url)) return _atsContextCache.get(parsed.url);
  const out = { ...parsed, live: null, title: '', company: '', location: '', questions: [] };
  if (!parsed.slug) {
    _atsContextCache.set(parsed.url, out);
    return out;
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    if (parsed.ats === 'greenhouse' && parsed.jobId) {
      const apiUrl = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(parsed.slug)}/jobs/${encodeURIComponent(parsed.jobId)}?questions=true`;
      const res = await fetch(apiUrl, { signal: ctrl.signal });
      out.live = res.ok ? true : res.status === 404 || res.status === 410 ? false : null;
      if (res.ok) {
        const d = await res.json();
        out.title = d.title || '';
        out.company = d.company_name || parsed.slug;
        out.location = d.location?.name || '';
        out.questions = [...(d.questions || []), ...(d.compliance || [])].map((q) => ({
          label: q.label,
          required: Boolean(q.required),
          fields: q.fields || [],
          description: q.description || '',
        }));
      }
    } else if (parsed.ats === 'lever' && parsed.jobId) {
      const apiUrl = `https://api.lever.co/v0/postings/${encodeURIComponent(parsed.slug)}/${encodeURIComponent(parsed.jobId)}`;
      const res = await fetch(apiUrl, { signal: ctrl.signal });
      out.live = res.ok ? true : res.status === 404 || res.status === 410 ? false : null;
      if (res.ok) {
        const d = await res.json();
        out.title = d.text || '';
        out.company = parsed.slug;
        out.location = d.categories?.location || '';
      }
    } else if (parsed.ats === 'ashby' && parsed.jobId) {
      // Ashby's GraphQL schema changed (isRemote / sections.fields cause GRAPHQL_VALIDATION_FAILED).
      // Use the official public posting-api first, then minimal GraphQL fallback, and NEVER mark live=false on GraphQL schema errors.
      const apiRes = await fetch(
        `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(parsed.slug)}?includeCompensation=true`,
        { signal: ctrl.signal }
      ).catch(() => null);
      if (apiRes?.status === 404 || apiRes?.status === 410) {
        out.live = false;
      } else if (apiRes?.ok) {
        const boardData = await apiRes.json().catch(() => null);
        const jobs = Array.isArray(boardData?.jobs) ? boardData.jobs : null;
        if (jobs) {
          const hitJob = jobs.find((j) => j.id === parsed.jobId || String(j.jobUrl || '').includes(parsed.jobId));
          if (hitJob) {
            out.live = hitJob.isListed !== false;
            out.title = hitJob.title || '';
            out.company = parsed.slug;
            out.location = hitJob.location || (hitJob.isRemote ? 'Remote' : '');
          }
        }
      }
      if (out.live === null) {
        const gqlRes = await fetch('https://jobs.ashbyhq.com/api/non-user-graphql?op=ApiJobPosting', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            operationName: 'ApiJobPosting',
            variables: { organizationHostedJobsPageName: parsed.slug, jobPostingId: parsed.jobId },
            query: `query ApiJobPosting($organizationHostedJobsPageName: String!, $jobPostingId: String!) {
              jobPosting(organizationHostedJobsPageName: $organizationHostedJobsPageName, jobPostingId: $jobPostingId) {
                id title locationName isListed
              }
            }`,
          }),
          signal: ctrl.signal,
        }).catch(() => null);
        if (gqlRes?.ok) {
          const g = await gqlRes.json().catch(() => null);
          if (!Array.isArray(g?.errors) || g.errors.length === 0) {
            const jp = g?.data?.jobPosting;
            out.live = Boolean(jp && jp.isListed !== false);
            if (jp) {
              out.title = jp.title || out.title;
              out.location = jp.locationName || out.location;
            }
          }
        }
      }
    } else if (parsed.ats === 'smartrecruiters' && parsed.jobId) {
      const res = await fetch(
        `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(parsed.slug)}/postings/${encodeURIComponent(parsed.jobId)}`,
        { signal: ctrl.signal }
      );
      if (res.status === 404 || res.status === 410) {
        out.live = false;
      } else if (res.ok) {
        const d = await res.json().catch(() => null);
        const closedStatus = d?.active === false || /closed|expired|filled|inactive/i.test(String(d?.status || ''));
        out.live = !closedStatus;
        if (d) {
          out.title = d.name || '';
          out.company = d.company?.name || parsed.slug;
          out.location = [d.location?.city, d.location?.country].filter(Boolean).join(', ');
        }
      }
    } else if (parsed.ats === 'breezy' && parsed.jobId) {
      const targetUrl = `https://${encodeURIComponent(parsed.slug)}.breezy.hr/p/${encodeURIComponent(parsed.jobId)}/apply`;
      const res = await fetch(targetUrl, { signal: ctrl.signal, redirect: 'follow' });
      const finalUrl = String(res.url || '');
      if (res.status === 404 || res.status === 410 || /^https?:\/\/[^/]+\.breezy\.hr\/?(?:\?.*)?$/i.test(finalUrl)) {
        out.live = false;
      } else if (res.ok) {
        const html = await res.text().catch(() => '');
        const pageTitle = extractHtmlTitle(html);
        const visibleTxt = stripHtmlScriptsAndStyles(html);
        if (/position is no longer accepting|no longer accepting applications|position has been filled|job opening you're looking for doesn't exist|no longer available/i.test(visibleTxt) || /^breezy\s*-\s*page\s*not\s*found/i.test(pageTitle)) {
          out.live = false;
        } else if (finalUrl.includes('/p/') && (/<form|cResume|position-apply|apply-form/i.test(html) || (/ng-app|ng-controller|ui-view|breezy/i.test(html) && pageTitle.length >= 3 && !/^breezy(?:\s*hr)?$/i.test(pageTitle)))) {
          out.live = true;
          out.company = out.company || parsed.slug;
          if (pageTitle && !/^breezy/i.test(pageTitle)) out.title = out.title || pageTitle.replace(/\s*-\s*Breezy\s*$/i, '').trim();
        }
      }
    } else if (parsed.ats === 'teamtailor' && parsed.url) {
      const res = await fetch(parsed.url, { signal: ctrl.signal, redirect: 'follow' });
      const finalUrl = String(res.url || '');
      if (res.status === 404 || res.status === 410 || !/\/jobs\/[a-z0-9-]+/i.test(finalUrl)) {
        out.live = false;
      } else if (res.ok) {
        const html = await res.text().catch(() => '');
        const visibleTxt = stripHtmlScriptsAndStyles(html);
        const pageTitle = extractHtmlTitle(html);
        if (/no longer accepting applications|job(?:s)?\s+(?:not\s+found|could\s+not\s+be\s+found|has\s+been\s+closed)|position has been filled|404\s*[-–|]?\s*not\s+found/i.test(`${pageTitle} ${visibleTxt.slice(0, 4000)}`)) {
          out.live = false;
        } else {
          out.live = true;
          out.company = out.company || parsed.slug;
          if (pageTitle) out.title = out.title || pageTitle;
        }
      }
    } else if (parsed.ats === 'recruitee' && parsed.url) {
      const res = await fetch(parsed.url, { signal: ctrl.signal, redirect: 'follow' });
      const finalUrl = String(res.url || '');
      if (res.status === 404 || res.status === 410 || !/\/o\/[^/?#]+/i.test(finalUrl)) {
        out.live = false;
      } else if (res.ok) {
        const html = await res.text().catch(() => '');
        const visibleTxt = stripHtmlScriptsAndStyles(html);
        const pageTitle = extractHtmlTitle(html);
        if (/no longer accepting applications|job(?:s)?\s+(?:not\s+found|could\s+not\s+be\s+found|has\s+been\s+closed)|position has been filled/i.test(`${pageTitle} ${visibleTxt.slice(0, 4000)}`)) {
          out.live = false;
        } else {
          out.live = true;
          out.company = out.company || parsed.slug;
          if (pageTitle) out.title = out.title || pageTitle;
        }
      }
    } else if (parsed.ats === 'workable' && parsed.url) {
      const res = await fetch(parsed.url, { signal: ctrl.signal, redirect: 'follow' });
      const finalUrl = String(res.url || '');
      if (res.status === 404 || res.status === 410 || /\/oops\b/i.test(finalUrl)) {
        out.live = false;
      } else if (res.ok) {
        const html = await res.text().catch(() => '');
        const pageTitle = extractHtmlTitle(html);
        const visibleTxt = stripHtmlScriptsAndStyles(html);
        if (/job is no longer available|no longer accepting applications|position has been filled/i.test(visibleTxt)) {
          out.live = false;
        } else if (/\/j\/[a-z0-9]+/i.test(finalUrl) && pageTitle && !/^workable$/i.test(pageTitle)) {
          out.live = true;
          out.title = out.title || pageTitle;
        }
      }
    } else if (/amazon\.jobs\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?jobs\/\d+/i.test(parsed.url || '')) {
      const res = await fetch(parsed.url, { signal: ctrl.signal, redirect: 'follow' });
      if (res.status === 404 || res.status === 410) {
        out.live = false;
      } else if (res.ok) {
        const html = await res.text().catch(() => '');
        const pageTitle = extractHtmlTitle(html);
        const visibleTxt = stripHtmlScriptsAndStyles(html);
        if (/sorry[,!]?\s+this job is no longer available|no longer accepting applications|job not found/i.test(visibleTxt.slice(0, 4000))) {
          out.live = false;
        } else {
          out.live = true;
          out.company = out.company || 'Amazon';
          if (pageTitle) out.title = out.title || pageTitle;
        }
      }
    } else if (/^https?:\/\/[^/]+\/o\/[^/?#]+/i.test(parsed.url || '')) {
      const res = await fetch(parsed.url, { signal: ctrl.signal, redirect: 'follow' });
      if (res.status === 404 || res.status === 410) {
        out.live = false;
      } else if (res.ok) {
        const html = await res.text().catch(() => '');
        const pageTitle = extractHtmlTitle(html);
        const visibleTxt = stripHtmlScriptsAndStyles(html);
        if (/no longer accepting applications|job has been closed|job posting could not be found|page not found|position has been filled/i.test(`${pageTitle} ${visibleTxt.slice(0, 4000)}`)) {
          out.live = false;
        } else {
          out.live = true;
          if (pageTitle) out.title = out.title || pageTitle;
        }
      }
    }
  } catch {
    // Keep null live state on network errors
  } finally {
    clearTimeout(timer);
  }
  _atsContextCache.set(parsed.url, out);
  return out;
}

const OPTION_BUCKETS = {
  yes: ['yes', 'y', 'true', 'opt in', 'opt-in', 'i agree', 'agree', 'i accept', 'accept', 'acknowledge', 'i acknowledge', 'confirm', 'i confirm', 'authorized', 'eligible'],
  no: ['no', 'n', 'false', 'opt out', 'opt-out', 'decline', 'do not', 'i do not', 'not applicable'],
  na: ['n/a', 'not applicable', 'none of the above', 'does not apply'],
  immediate: ['immediate', 'immediately', '0 days', '0 - 15 days', '0-15 days', '0 to 15', 'less than 15', 'available immediately', 'now', 'none', '0'],
  male: ['male', 'man', 'he/him', 'he / him'],
  bachelors: ["bachelor's degree", "bachelor's", 'bachelors', 'bachelor', 'bachelor of engineering', 'bachelor of technology', 'bachelor of science', 'b.tech.', 'b.tech', 'b.e.', 'b.e', 'b.s.', 'b.s', 'b.a.', 'b.a', 'bachelor degree', "bachelor's or higher", 'four year degree', '4-year degree', 'college graduate', 'college degree', 'university degree', 'undergraduate'],
  prefer_not_to_say: ['prefer not to disclose', 'prefer not to say', 'decline to self identify', 'decline to state', 'choose not to disclose', 'i do not wish to answer', 'do not wish to disclose', 'decline'],
  not_veteran: ['i am not a protected veteran', 'not a protected veteran', 'no, i am not a veteran', 'not a veteran', 'no'],
  not_disabled: ['no, i do not have a disability', 'i do not have a disability', 'no', 'prefer not to say', 'do not wish to answer'],
  indian: ['india', 'indian', 'republic of india', 'in (+91)', '+91'],
  referral: ['linkedin', 'careers website', 'company website', 'corporate website', 'website', 'job board', 'online job board', 'other'],
  hybrid: ['hybrid', 'on-site', 'onsite', 'remote', 'flexible'],
};

function normalizeOptText(opt) {
  // Strip leading enumeration prefixes ('1. ', '2) ') and Unicode diacritics (e.g. Workday 'Karnātaka' -> 'Karnataka').
  const raw = typeof opt === 'string' ? opt : (opt?.label ?? opt?.text ?? opt?.title ?? opt?.value ?? '');
  return normalizeText(String(raw).replace(/^\s*\d+\s*[.)]\s*/, '').normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
}

/**
 * Map a desired scalar/boolean answer onto the closest DOM option object/label.
 */
export function matchOption(desiredValue, rawOptions = [], field = {}) {
  const options = rawOptions
    .map((o, idx) => ({
      index: idx,
      label: normalizeOptText(o),
      value: typeof o === 'object' && o !== null && 'value' in o ? String(o.value) : normalizeOptText(o),
      raw: o,
    }))
    .filter((o) => o.label && !/^(--|select|choose|please select)/i.test(o.label));

  if (!options.length) return null;

  const desiredStr = normalizeText(
    desiredValue === true ? 'Yes' : desiredValue === false ? 'No' : String(desiredValue ?? '')
  );
  const desiredLower = desiredStr.toLowerCase();

  // 1. Exact or normalized label/value match
  for (const o of options) {
    if (o.label.toLowerCase() === desiredLower || o.value.toLowerCase() === desiredLower) {
      return { option: o, score: 1.0, method: 'exact' };
    }
  }

  // 2. Numeric range option match ("1", "0-2 years", "Less than 6 years", "1+")
  if (/^\d+(?:\.\d+)?$/.test(desiredLower)) {
    const n = Number(desiredLower);
    for (const o of options) {
      const ltM = o.label.match(/(?:less\s+than|under|up\s+to|<)\s*(\d+(?:\.\d+)?)/i);
      if (ltM && n < Number(ltM[1])) {
        return { option: o, score: 0.92, method: 'numeric_less_than' };
      }
      const rangeM = o.label.match(/^(\d+(?:\.\d+)?)\s*(?:-|to|–)\s*(\d+(?:\.\d+)?)/i);
      if (rangeM && n >= Number(rangeM[1]) && n <= Number(rangeM[2])) {
        return { option: o, score: 0.94, method: 'numeric_range' };
      }
      const plusM = o.label.match(/^(\d+(?:\.\d+)?)\+/);
      if (plusM && n >= Number(plusM[1])) {
        return { option: o, score: 0.88, method: 'numeric_plus' };
      }
    }
  }

  // 3. Semantic bucket match
  const activeBuckets = [];
  for (const [, aliases] of Object.entries(OPTION_BUCKETS)) {
    if (aliases.some((a) => desiredLower === a || (a.length > 3 && desiredLower.includes(a)))) {
      activeBuckets.push(aliases);
    }
  }
  const isImmediateDesired = OPTION_BUCKETS.immediate.includes(desiredLower);
  const safeOptions = (desiredLower === 'india' || desiredLower === 'indian')
    ? options.filter((o) => !/british indian ocean|\bbiot\b|\+246/i.test(o.label))
    : isImmediateDesired
      ? options.filter((o) => !(/\bserving\b.*\bnotice\b|\bcurrently\s+serving\b|\b(?:30|45|60|90)\s*days?\b/i.test(o.label) && !/\b(?:immediate|0\s*days?|0\s*[-–to]+\s*15)\b/i.test(o.label)))
      : options;
  if (activeBuckets.length) {
    for (const aliases of activeBuckets) {
      for (const alias of aliases) {
        const found = safeOptions.find((o) => o.label.toLowerCase() === alias || o.value.toLowerCase() === alias);
        if (found) return { option: found, score: 0.92, method: 'bucket_exact' };
      }
      for (const alias of aliases) {
        if (alias.length < 3) continue;
        const esc = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`(?:^|[^a-z0-9])${esc}(?:$|[^a-z0-9])`, 'i');
        const found = safeOptions.find((o) => re.test(o.label));
        if (found) return { option: found, score: 0.85, method: 'bucket_substr' };
      }
    }
  }

  // 3.5. Boolean/short-token prefix rule: 'No' must match 'No, I am located
  // outside of the United States' style options (2-char desired can never
  // pass the token-overlap threshold — WAVE-108).
  if (desiredLower.length >= 2 && desiredLower.length <= 4 && ['yes', 'no', 'true', 'false', 'maybe'].includes(desiredLower)) {
    const boolFound = safeOptions.find((o) => {
      const l = o.label.toLowerCase();
      return l === desiredLower || l.startsWith(desiredLower + ' ') || l.startsWith(desiredLower + ',') || l.startsWith(desiredLower + '.') || l.startsWith(desiredLower + '!');
    });
    if (boolFound) return { option: boolFound, score: 0.9, method: 'boolean_prefix' };
  }

  // 4. Token overlap + containment fallback (guard against generic noun-only false positives like "University")
  const GENERIC_NOUNS = new Set(['university', 'college', 'institute', 'school', 'academy', 'technology', 'engineering', 'degree', 'india', 'city', 'state', 'company', 'other', 'notice', 'period', 'days', 'months', 'years']);
  const dToksAll = tokenize(desiredStr, false);
  const dToks = new Set(dToksAll.filter((t) => !GENERIC_NOUNS.has(t)));
  const useToks = dToks.size ? dToks : new Set(dToksAll);
  let best = null;
  let bestScore = 0;
  for (const o of safeOptions) {
    const oLower = o.label.toLowerCase();
    if (desiredLower.length > 2 && (oLower.includes(desiredLower) || desiredLower.includes(oLower))) {
      const s = 0.85;
      if (s > bestScore) { bestScore = s; best = o; }
      continue;
    }
    const oToks = tokenize(o.label, false).filter((t) => !GENERIC_NOUNS.has(t) || !dToks.size);
    if (!useToks.size || !oToks.length) continue;
    const overlap = oToks.filter((t) => useToks.has(t)).length;
    const score = overlap / Math.max(useToks.size, oToks.length);
    if (score > bestScore) { bestScore = score; best = o; }
  }
  if (best && bestScore >= 0.55) {
    return { option: best, score: Number(bestScore.toFixed(2)), method: 'token_overlap' };
  }
  return null;
}

/**
 * Match a CreatableSelect entry or an explicit "Not Listed" / "Other" option
 * when a university directory omits the candidate's school (never picks another school).
 */
export function matchUnlistedSchoolOption(rawOptions = [], desiredValue = 'Chitkara University') {
  const options = rawOptions
    .map((o, idx) => ({
      index: idx,
      label: normalizeOptText(o),
      value: typeof o === 'object' && o !== null && 'value' in o ? String(o.value) : normalizeOptText(o),
      raw: o,
    }))
    .filter((o) => o.label && !/^(--|select|choose|please select)/i.test(o.label));
  if (!options.length) return null;

  const firstTok = normalizeText(String(desiredValue || '')).toLowerCase().split(/\s+/)[0];
  const creatable = options.find((o) => {
    const l = o.label.toLowerCase();
    return l.startsWith('create ') && (!firstTok || l.includes(firstTok));
  });
  if (creatable) return { option: creatable, score: 0.9, method: 'school_creatable' };

  const tiers = [
    {
      re: /^(?:\d+\s*[-–:]\s*)?(?:(?:my\s+)?(?:school|university|college|institution)(?:\s*[\/,&-]\s*(?:school|university|college|institution))*\s*(?:is\s+)?not\s+listed|other\s+(?:university|college|school|institution)|other\s*(?:\(\s*(?:not\s+listed|please\s+specify)\s*\)|[-–/]\s*not\s+listed)|not\s+listed\s*[-–/]\s*other)$/i,
      score: 0.88,
      method: 'school_unlisted_specific',
    },
    { re: /^(?:\d+\s*[-–:]\s*)?(?:not\s+listed(?:\s+here)?|unlisted|not\s+in\s+(?:the\s+)?list)$/i, score: 0.85, method: 'school_unlisted' },
    { re: /^(?:\d+\s*[-–:]\s*)?(?:other|none\s+of\s+the\s+above)$/i, score: 0.82, method: 'school_other' },
  ];
  for (const { re, score, method } of tiers) {
    const hit = options.find((o) => re.test(o.label));
    if (hit) return { option: hit, score, method };
  }
  return null;
}

/**
 * Match explicit affirmative privacy/consent/terms dropdown choices
 * (e.g. "I have read the Privacy Notice.", "I agree", "Yes").
 */
export function matchConsentOption(rawOptions = []) {
  const options = rawOptions
    .map((o, idx) => ({
      index: idx,
      label: normalizeOptText(o),
      value: typeof o === 'object' && o !== null && 'value' in o ? String(o.value) : normalizeOptText(o),
      raw: o,
    }))
    .filter((o) => o.label && !/^(--|select|choose|please select)/i.test(o.label));
  if (!options.length) return null;

  const patterns = [
    /^i\s+have\s+read(?:\s+(?:the\s+)?privacy\s+(?:notice|policy)|.*)?$/i,
    /^(?:i\s+)?(?:acknowledge(?:d)?|accept(?:ed)?|agree(?:d)?|consent(?:ed)?|confirm(?:ed)?)(?:\s+(?:and\s+)?(?:agree|accept|acknowledge|consent))?\.?$/i,
    /^(?:yes|true)\b/i,
  ];
  for (const re of patterns) {
    const hit = options.find((o) => re.test(o.label) && !/\b(?:do not|don't|decline|no|not\s+(?:confirm|agree|accept|consent)|opt[\s-]?out|disagree)\b/i.test(o.label));
    if (hit) return { option: hit, score: 0.92, method: 'consent_affirmative' };
  }
  return null;
}

function resolveCountryTarget(text, context) {
  const t = cleanQuestionText(text);
  const loc = cleanQuestionText(context?.location || '');
  const foreignMatch = /\b(united states|u\.s\.a?\.?|usa|uk|united kingdom|canada|australia|singapore|europe|eu|germany|netherlands|ireland|france|japan|uae|dubai|h-1b|green card)\b/.exec(t);
  if (foreignMatch && !/\bindia\b/.test(t)) return { target: 'foreign', country: foreignMatch[1] };
  if (/\bindia|bengaluru|bangalore|hyderabad|pune|mumbai|delhi|ncr|noida|gurgaon|chennai|kolkata\b/.test(t)) {
    return { target: 'india', country: 'India' };
  }
  if (loc && /\b(united states|usa|san francisco|new york|london|uk|toronto|canada|berlin|germany|singapore|sydney)\b/.test(loc) && !/\b(india|remote|global|anywhere)\b/.test(loc)) {
    return { target: 'foreign', country: loc };
  }
  return { target: 'india', country: 'India' };
}

function formatSalaryValue(text, fieldType, facts, prof) {
  const t = cleanQuestionText(text);
  const isNumeric = fieldType === 'number';
  const isUsd = /\b(usd|\$|dollars?)\b/.test(t);
  const isHourly = /\b(hour|hourly|\/hr|per hour)\b/.test(t);
  const isMonthly = /\b(month|monthly|\/mo|per month)\b/.test(t);
  const isLakh = /\b(lpa|lakh|lakhs|lac|lacs)\b/.test(t);
  const isCurrent = /\b(current|present|last|previous|existing)\b/.test(t);
  const isVariable = /\b(variable|bonus)\b/.test(t);

  if (isHourly) return isNumeric ? String(facts.expectedHourlyUSD || 25) : `${facts.expectedHourlyUSD || 25} USD/hr`;
  if (isUsd) return isNumeric ? String(facts.expectedAnnualUSD || 50000) : `${facts.expectedAnnualUSD || 50000} USD`;
  if (/\bcurrent\b.*\bexpected\b|\bcurrent\s*(?:&|and|\/)\s*expected\b/i.test(t) && !isNumeric) {
    return `Current: ${facts.lastAnnualPayINR || prof.currentSalary || 1044000} INR | Expected: ${facts.expectedFixedCTCINR || prof.expectedSalary || 1200000} INR`;
  }
  if (isVariable && isCurrent) return String(facts.lastVariablePayINR ?? 0);

  if (isCurrent) {
    if (isMonthly) return String(facts.lastMonthlyPayINR || 87000);
    if (isLakh) return isNumeric ? '10.44' : '10.44 LPA';
    return String(facts.lastAnnualPayINR || prof.currentSalary || 1044000);
  }
  if (isMonthly) return String(facts.expectedMonthlyPayINR || 100000);
  if (isLakh) return isNumeric ? '12' : '12 LPA';
  return isNumeric ? String(facts.expectedFixedCTCINR || prof.expectedSalary || 1200000) : String(facts.expectedFixedCTCINR || prof.expectedSalary || 1200000);
}

const SKILL_ALIASES = {
  js: 'JavaScript',
  ts: 'TypeScript',
  postgres: 'SQL',
  postgresql: 'SQL',
  node: 'Node.js',
  nodejs: 'Node.js',
  reactjs: 'React',
  react: 'React',
  spark: 'Apache Spark',
  pyspark: 'PySpark',
  'google cloud': 'GCP',
  gcp: 'GCP',
  aws: null,
  kubernetes: null,
  k8s: null,
  docker: null,
  golang: null,
  go: null,
  rust: null,
};

function resolveSkillYears(label, candidate) {
  const clean = cleanQuestionText(label);
  const skillMap = candidate.skillYears || {};
  const entries = Object.entries(skillMap).sort((a, b) => b[0].length - a[0].length);
  for (const [skill, yrs] of entries) {
    const escaped = skill.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?:^|\\b)${escaped}(?:$|\\b)`).test(clean)) {
      return { matched: true, skill, years: yrs };
    }
  }
  for (const [alias, canonical] of Object.entries(SKILL_ALIASES)) {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?:^|\\b)${escaped}(?:$|\\b)`).test(clean)) {
      if (canonical && canonical in skillMap) {
        return { matched: true, skill: canonical, years: skillMap[canonical] };
      }
      return { matched: true, skill: alias, years: candidate.unlistedSkillYears ?? 0 };
    }
  }
  const noExp = (candidate.applicationPreferences?.noExperienceWith || []).map((s) => String(s).toLowerCase());
  for (const ne of noExp) {
    const escaped = ne.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?:^|\\b)${escaped}(?:$|\\b)`).test(clean)) {
      return { matched: true, skill: ne, years: 0 };
    }
  }
  const hasSpecificTechPrompt = /\b(with|in|using|on)\s+[a-z0-9+.#-]+/i.test(clean) && !/\b(with us|in total|in industry|in software|in engineering|in programming)\b/.test(clean);
  if (!hasSpecificTechPrompt && (/\b(total|overall|relevant|industry|professional|software|coding|programming|work|engineering)\b/.test(clean) || /^how many years of experience do you have\??$/.test(clean))) {
    return { matched: true, skill: 'totalYearsExperience', years: candidate.professional?.totalYearsExperience ?? 1 };
  }
  return { matched: true, skill: 'unlisted', years: candidate.unlistedSkillYears ?? 0 };
}

const NEG_CONSENT_CHOICE_RE = /^\s*no\b|\b(?:do\s+not|don'?t|decline|disagree|refuse|deny|reject|neither|opt[\s-]?out|prefer\s+not|not\s+(?:agree|consent|accept|confirm|willing)|withdraw)\b/i;
const AFFIRM_CONSENT_CHOICE_RE = /^(?:yes|true|i\s+agree|agree|i\s+accept|accept|i\s+have\s+read|i\s+acknowledge|i\s+consent|i\s+confirm|by\s+checking|consent|acknowledge|i\s+understand|confirm|confirmed|acknowledged|accepted|agreed)\b/i;

/**
 * Single source of truth for whether a checkbox choice label expresses affirmative consent.
 * Used by both value-finder.mjs and cu-fill.mjs so multi-checkbox consent rules never drift.
 */
export function isAffirmativeConsentChoice(choiceText, rule = '') {
  const txt = normalizeText(choiceText || '');
  if (txt && NEG_CONSENT_CHOICE_RE.test(txt)) return false;
  if (AFFIRM_CONSENT_CHOICE_RE.test(txt)) return true;
  if (rule === 'declarations.consent') {
    return !txt || /\b(?:data\s+protection|privacy|notice|terms|gdpr|data\s+processing|background\s+check|consent|acknowledge|understand|certify|declare)\b/i.test(txt);
  }
  return false;
}

function coerceResult(rawVal, field, rule, source, confidence, candidate) {
  const fieldType = (field.type || '').toLowerCase();
  const options = field.options || [];
  let val = rawVal;

  if (fieldType === 'checkbox') {
    const choiceLbl = normalizeText(field.choiceLabel || '');
    const inGroup = Boolean(field.isMultiCheckbox || (field.name && field.name.endsWith('[]')) || options.length > 1);
    if (typeof val === 'string') {
      const vLower = val.trim().toLowerCase();
      const isAffirmStr = /^(?:yes|true|1|agree|i\s+agree|accept|i\s+accept|confirm|i\s+confirm|consent|i\s+consent|consent\s+provided|acknowledge|acknowledged|i\s+acknowledge|accepted|confirmed|i\s+understand|checked)$/i.test(vLower);
      const isNegStr = /^(?:no|false|0|decline|disagree|i\s+do\s+not\s+(?:agree|consent|accept)|do\s+not\s+(?:agree|consent|accept))$/i.test(vLower);
      if (!inGroup && isAffirmStr) val = true;
      else if (!inGroup && isNegStr) val = false;
      else if (inGroup && isAffirmStr && isAffirmativeConsentChoice(choiceLbl, rule)) val = true;
      else if (choiceLbl) {
        const mChoice = matchOption(val, [choiceLbl], field);
        val = Boolean(mChoice);
      } else if (options.length > 0) {
        const mOpts = matchOption(val, options, field);
        if (!mOpts) return { value: null, confidence: 0, source, rule, optionMatch: null, abstained: true, reason: `Desired "${val}" did not match checkbox options` };
        return { value: mOpts.option.label, confidence: Math.min(confidence, mOpts.score), source, rule, optionMatch: mOpts, abstained: false };
      } else {
        return { value: null, confidence: 0, source, rule, optionMatch: null, abstained: true, reason: `Multi-checkbox choice label unknown for "${val}"` };
      }
    } else if (typeof val === 'boolean' && inGroup) {
      const trustedGroupRule = /^(?:semantic\.multiCheckbox|skills\.cloudPlatformCheckbox|location\.preferredOfficeCheckbox)/.test(rule || '');
      if (trustedGroupRule && choiceLbl) {
        return { value: val, confidence, source, rule, optionMatch: null, abstained: false };
      }
      if (!val || !isAffirmativeConsentChoice(choiceLbl, rule)) {
        return { value: null, confidence: 0, source, rule, optionMatch: null, abstained: true, reason: 'Refusing boolean coercion on multi-checkbox item' };
      }
      val = true;
    }
    return { value: Boolean(val), confidence, source, rule, optionMatch: null, abstained: false };
  }

  if (options.length > 0) {
    const m = matchOption(val, options, field);
    if (!m) {
      return { value: null, confidence: 0, source, rule, optionMatch: null, abstained: true, reason: `Desired "${val}" did not match options` };
    }
    return { value: m.option.label, confidence: Math.min(confidence, m.score), source, rule, optionMatch: m, abstained: false };
  }

  if (fieldType === 'number') {
    if (typeof val === 'boolean') return { value: null, confidence: 0, source, rule, optionMatch: null, abstained: true, reason: 'Boolean incompatible with numeric field' };
    const m = String(val).replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
    if (!m) return { value: null, confidence: 0, source, rule, optionMatch: null, abstained: true, reason: `Non-numeric value "${val}" for numeric input` };
    return { value: m[0], confidence, source, rule, optionMatch: null, abstained: false };
  }

  const outStr = typeof val === 'boolean' ? (val ? 'Yes' : 'No') : String(val);
  return { value: outStr, confidence, source, rule, optionMatch: null, abstained: false };
}

export function passesHybridSafety(label, val, fType, field = {}) {
  const q = cleanQuestionText(label);
  const valStr = String(val ?? '').trim();
  if (/vivek mahajan/i.test(valStr) && !/\bfather\b/.test(q)) return false;
  const isPhoneOrCodeField = /\b(?:phone|mobile|telephone|contact\s+number|postal|zip|pin.?code|pincode|year|graduation|date|aadhaar|aadhar)\b/.test(q);
  const isSalaryVal = !isPhoneOrCodeField && (/^\d{4,9}$/.test(valStr) || /\b(?:lpa|usd|inr)\b/i.test(valStr));
  const isBoolVal = typeof val === 'boolean' || /^(?:yes|no|true|false)$/i.test(valStr);
  const isCompanyVal = /^(?:unemployed|morgan stanley)$/i.test(valStr);
  const openTextPrompt = /\b(start date|end date|reason|employer|company|job title|signature|who|responsibilities|describe|explain)\b/.test(q);
  if (isSalaryVal && !/\b(salary|ctc|compensation|pay|remuneration|stipend|rate)\b/.test(q)) return false;
  if (isBoolVal && openTextPrompt && !/^(?:are|do|does|did|have|has|will|were|would)\b/.test(q)) return false;
  if (isCompanyVal && /\b(start date|end date|reason|salary|title|who|signature)\b/.test(q)) return false;
  if (fType === 'date' && (isBoolVal || isCompanyVal)) return false;
  if ((fType === 'combobox' || /\b(?:location|city)\b/.test(q)) && /^i am based in\b/i.test(valStr)) return false;
  if (/\b(?:scale\s+of|1\s*(?:-|to)\s*(?:5|10)|rate\s+your|competency)\b/.test(q) && (valStr.length > 40 || !/\d/.test(valStr))) return false;
  // Never let PAN/Aadhaar/SSN or words like "Mobile" (from "Phone Device Type") leak onto phone number fields via fuzzy qaMatch.
  if (/\b(?:phone|mobile|telephone|contact\s+number)\b/.test(q) && !/\b(?:device|phone|number)\s*type\b/.test(q) && valStr.replace(/\D/g, '').length < 7) return false;
  if (/\b(?:phone|mobile|telephone|contact\s+number)\b/.test(q) && (/^[A-Z]{5}\d{4}[A-Z]$/i.test(valStr) || /^\d{12}$/.test(valStr))) return false;
  if (/\b(?:pan\b|aadhaar|aadhar|ssn|passport)\b/.test(q) && /^\+?[\d\s()-]{10,14}$/.test(valStr) && !/aadhaar|aadhar/.test(q)) return false;
  // Never return Yes/No on open-ended "anything else / tell us about you" narrative prompts.
  if (isBoolVal && /\b(?:anything\s+(?:else|more)|additional\s+info(?:rmation)?|tell\s+us\s+about\s+you)\b/.test(q)) return false;
  return true;
}

/**
 * Resolve a single inspected form field deterministically + semantically using grounded candidate facts.
 */
export function resolveField(field, context = {}, candidate = loadCandidate()) {
  const p = candidate.personal || {};
  const prof = candidate.professional || {};
  const facts = candidate.confirmedFacts || {};
  const decl = candidate.declarations || {};
  const eeo = candidate.eeo || {};
  const edu = (candidate.education && candidate.education[0]) || {};
  const exp = (candidate.experience && candidate.experience[0]) || {};

  const rawLabelText = normalizeText([field.label, field.ariaLabel, field.placeholder].filter(Boolean).join(' '));
  const label = rawLabelText.replace(/\s*\(?\s*if\s+(?:you\s+are\s+)?using\s+(?:an?\s+)?ai\b[\s\S]*$/i, '').trim() || rawLabelText;
  const labelClean = cleanQuestionText(String(field.label || label).replace(/\s*\(?\s*if\s+(?:you\s+are\s+)?using\s+(?:an?\s+)?ai\b[\s\S]*$/i, '').trim() || field.label || label);
  const attrStr = normalizeText([field.name, field.id, field.autocomplete].filter(Boolean).join(' ')).toLowerCase();
  const fullHint = cleanQuestionText(`${label} ${attrStr}`);
  const fType = (field.type || field.tag || '').toLowerCase();
  const ctxLoc = resolveCountryTarget(label, context);

  // 1. File uploads
  if (fType === 'file') {
    if (/cover.?letter/i.test(fullHint)) {
      const coverPdf = [
        path.join(REPO_ROOT, 'state/autoapply/portal-review/cover-letter.pdf'),
        path.join(REPO_ROOT, 'state/autoapply/resumes/Shivam_Mahajan_Cover_Letter.pdf'),
      ].find((cp) => fs.existsSync(cp));
      if ((field.required || context.requireCoverLetter) && coverPdf) {
        return { value: coverPdf, confidence: 0.95, source: 'candidate.documents', rule: 'cover_letter_pdf', abstained: false };
      }
      return { value: null, confidence: 0.9, source: 'rule', rule: 'optional_cover_letter_skip', abstained: !field.required, reason: 'Cover letter optional' };
    }
    if ((/\bautofill\b/i.test(fullHint) || /\bapplication\s+limits\b/i.test(fullHint)) && !/^_?systemfield_resume$|^resume$/i.test(`${field.id || ''} ${field.name || ''}`.trim())) {
      return { value: null, confidence: 0.94, source: 'rule', rule: 'autofill_banner_skip', abstained: true, reason: 'Autofill banner input skipped' };
    }
    const isResumeHint = /\b(?:resume|cv|curriculum(?:\s+vitae)?)\b/i.test(fullHint);
    const isNonResumeSlot = /\b(?:additional\s+files?|other\s+(?:files?|documents?|attachments?)|supporting\s+doc(?:ument)?s?|transcript|academic\s+record|portfolio|work\s+sample|writing\s+sample|certificate|certification|headshot|avatar|profile\s*photo|photo|reference\s*letter|recommendation)\b/i.test(fullHint);
    if (!isResumeHint && isNonResumeSlot) {
      return { value: null, confidence: 0.92, source: 'rule', rule: 'optional_non_resume_file_skip', abstained: !field.required, reason: 'Non-resume file slot optional' };
    }
    let resolvedResume = getResumePath(candidate, context);
    const acc = String(field.accept || '').toLowerCase();
    const wantsDocxOnly = (acc.includes('.doc') || acc.includes('wordprocessingml') || acc.includes('msword')) && !acc.includes('.pdf') && !acc.includes('application/pdf');
    if (wantsDocxOnly && typeof resolvedResume === 'string' && /\.pdf$/i.test(resolvedResume)) {
      const docxCandidate = resolvedResume.replace(/\.pdf$/i, '.docx');
      if (fs.existsSync(docxCandidate)) {
        return { value: docxCandidate, confidence: 0.99, source: 'candidate.documents', rule: 'resume_docx', abstained: false };
      }
    }
    return { value: resolvedResume, confidence: 0.99, source: 'candidate.documents', rule: 'resume_pdf', abstained: false };
  }

  // 2. Employer-scoped exact answers from candidate.answers
  if (context.employerKey && Array.isArray(candidate.answers)) {
    const empLower = context.employerKey.toLowerCase();
    const labelClean = cleanQuestionText(field.label || label);
    const exactEmp = candidate.answers.find(
      (a) => a.scope === 'EMPLOYER_SCOPED' && String(a.employerKey || '').toLowerCase() === empLower && cleanQuestionText(a.question) === labelClean
    );
    if (exactEmp) return coerceResult(exactEmp.value, field, 'employer_scoped_answer', 'candidate.answers', 0.99, candidate);
  }

  // 3. Deterministic field rules (metadata & regex cascade)
  const hit = (v, r, c = 0.97) => coerceResult(v, field, r, 'deterministic', c, candidate);

  if (/\bfirst.?name\b|given.?name|\bfname\b/.test(fullHint) && !/preferred|\blast.?name\b|\bfamily.?name\b/.test(fullHint)) return hit(p.firstName, 'personal.firstName', 0.99);
  if (/\b(middle.?name|mname)\b/.test(fullHint)) return hit('', 'personal.middleName_empty', 0.95);
  if (/\blast.?name\b|\bsurname\b|\bfamily.?name\b|\blname\b/.test(fullHint) && !/\bfirst.?name\b|given.?name/.test(fullHint)) return hit(p.lastName, 'personal.lastName', 0.99);
  if (/\bpreferred.?first.?name\b|\bpreferred.?name\b/.test(fullHint)) {
    return hit(fType === 'radio' || field.options?.length ? false : p.firstName, 'personal.preferredName', 0.95);
  }
  if (/\bmcp servers?\b|\bagent-?based\b/.test(fullHint)) return hit(field.options?.length ? 'Limited exposure' : 'Limited practical exposure with MCP servers and AI coding agents.', 'skills.mcpAgents', 0.91);
  if (/\bfull sdlc\b|\bacross the full sdlc\b/.test(fullHint)) return hit(prof.totalYearsExperience ?? 1, 'professional.sdlcYears', 0.92);
  if (/\bavailable immediately\b/.test(fullHint) && field.options?.length) return hit('I am available immediately', 'professional.availableImmediately', 0.94);
  if (/outside\s+business\s+activit/i.test(fullHint)) {
    if (fType === 'text' || fType === 'textarea' || (!field.options?.length && fType !== 'checkbox' && fType !== 'radio')) {
      return hit('N/A', 'declarations.outsideBusinessActivities_na', 0.95);
    }
    if (yesNo || field.options?.length) return hit(false, 'declarations.outsideBusinessActivities_no', 0.95);
  }
  // WAVE-117: acknowledgement/consent comboboxes (Privacy Notice*, availability*, declare*) -> Yes.
  // Allow empty options too since modern Greenhouse React-Selects lazy-load consent options on click.
  if ((/^(?:privacy\s*(?:notice|policy)|data\s*(?:processing|protection|privacy))\b/i.test(fullHint) || (field.options?.length && /privacy|data (processing|protection)|consent|declare|acknowledg|i agree/.test(fullHint)) || /\bconsent\s+to\s+(?:the\s+)?(?:privacy|data\s+protection|receiv(?:e|ing)\s+follow[- ]?up)/i.test(fullHint)) && !/\b(?:sms|text\s*messag|whatsapp|marketing|promotional|newsletter|commercial|special\s+offers)\b/i.test(fullHint)) return hit(true, 'declarations.privacy_yes', 0.93);
  if (/\bconsent\s+to\s+receiv(?:e|ing)\s+(?:follow[- ]?up\s+communications|sms|text\s*messages?|whatsapp)\b/i.test(fullHint)) return hit(true, 'declarations.followup_yes', 0.92);
  if (/\b(?:employment\s+history)\b/i.test(fullHint) && !/\b(?:upload|attach|list|describe|provide|previous\s+employer)\b/i.test(fullHint)) return hit(false, 'workAuthorization.formerEmployee', 0.92);
  if (/\b(?:highest\s+level\s+of\s+education|what\s+degree\s+have\s+you\s+earned)\b/i.test(fullHint)) {
    if (field.options?.length) {
      const degPick = ['Bachelor of Engineering', "Bachelor's Degree", 'Bachelor', 'Undergraduate', 'B.E.', 'B.Tech'].find((c) => matchOption(c, field.options, field));
      if (degPick) return hit(degPick, 'education.degreeLevel', 0.95);
    }
    return hit(edu.degree || 'Bachelor of Engineering', 'education.degreeLevel', 0.94);
  }
  if (field.options?.length && /are you available|you are available|can you (join|start)|willing to (relocate|commute|work (on)?-?site|hybrid)/.test(fullHint)) return hit(true, 'declarations.availability_yes', 0.9);
  if (fType !== 'checkbox' && /\b(?:electronic|e\s*-?|digital)\s*signature\b|\bapplicant'?s?\s+signature\b/.test(fullHint)) {
    return hit(`${p.firstName} ${p.lastName}`.trim(), 'personal.electronicSignature', 0.98);
  }
  if (/father.?s?\s*name/.test(fullHint)) return hit(facts.fatherName || p.fatherName, 'personal.fatherName', 0.99);
  // Prefix/Salutation MUST precede fullName so Workday "Prefix Select One" never receives "Shivam Mahajan".
  if (/\b(prefix|salutation|honourific|honorific)\b/.test(fullHint)) return hit(p.prefix || 'Mr.', 'personal.prefix', 0.97);
  if ((/^(?:full.?name|legal.?name|candidate.?name|your name|name)$/.test(labelClean) || /_systemfield_name/.test(attrStr) || /\b(full.?name|legal.?name|legal\s+first\s+name\s+and\s+(?:legal\s+)?last\s+name|candidate.?name|your name)\b/.test(fullHint)) && !/father|mother|company|employer|university|school|referr|prefix|salutation/.test(fullHint)) {
    return hit(`${p.firstName} ${p.lastName}`.trim(), 'personal.fullName', 0.98);
  }
  if (/\b(email|e-mail)\b/.test(fullHint) && !/friend|referr|manager/.test(fullHint)) return hit(p.email, 'personal.email', 0.99);

  const isPhoneWithCountryNum = (/\bphone\s*number\b/i.test(fullHint) || (fType === 'tel' && !/^(?:phone\s*)?country\s*code$/i.test(labelClean))) && !field.options?.length && field.widget !== 'combobox' && !['select', 'combobox'].includes(fType);
  if (!isPhoneWithCountryNum && /\bphone.*country|country.*code|dial.?code\b/.test(fullHint)) return hit('India', 'personal.phoneCountryCode', 0.96);
  if (/\bphone.?device.?type|device type\b/.test(fullHint)) return hit(p.phoneDeviceType || 'Mobile', 'personal.phoneDeviceType', 0.97);
  if (/\b(phone|mobile|telephone|contact number)\b/.test(fullHint) && !/type|extension/.test(fullHint) && (isPhoneWithCountryNum || !/country|code/.test(fullHint))) {
    const rawPhone = String(p.phone || '');
    const tenDigit = rawPhone.replace(/^\+?91[\s-]?/, '').replace(/\D/g, '');
    const wantsCountryIncluded = /\bwith\s+country\s+code\b|\binclude\s+(?:the\s+)?country\s+code\b|\binternational\s+format\b/i.test(fullHint);
    const hasCountryDialUi = !wantsCountryIncluded && Boolean(field.hasCountryCodeUi || /greenhouse|ashby/.test(parseAtsUrl(context.url).ats));
    return hit(hasCountryDialUi && tenDigit.length === 10 ? tenDigit : rawPhone, 'personal.phone', 0.98);
  }

  if (/\b(prefix|salutation|title mr|honourific)\b/.test(fullHint)) return hit(p.prefix || 'Mr.', 'personal.prefix', 0.95);
  if (/\bpronouns?\b/.test(fullHint)) return hit(p.pronouns || 'He/Him', 'personal.pronouns', 0.95);
  if (/\b(?:professional\s+)?references?\b|\breferees?\b|\bprovide\s+\d+\s+.*contacts?\b/i.test(fullHint) && !/\b(?:your|candidate|applicant|personal)\s+(?:linkedin|email|phone|contact)\b/i.test(fullHint)) {
    return { value: null, confidence: 0.96, source: 'rule', rule: 'references.abstain', abstained: true, reason: 'Professional references cannot be fabricated from candidate profile' };
  }
  if (/\blinkedin\b/.test(fullHint)) return hit(p.linkedinUrl, 'personal.linkedinUrl', 0.99);
  if (/\bgithub\b/.test(fullHint)) return hit(p.githubUrl, 'personal.githubUrl', 0.99);
  if (/\b(?:twitter|x\s*\(fka\s*twitter\)|facebook)\b/i.test(fullHint) && !/\b(?:experience|ads|marketing|api)\b/i.test(fullHint)) {
    return { value: null, confidence: 0.96, source: 'rule', rule: 'social.optional_skip', abstained: !field.required, reason: 'Optional social profile skipped per candidate.applicationPreferences' };
  }
  if (/\b(?:under\s+any\s+.*scholarship|government\s+scholarship|scholarship\s+program|service\s+bond|training\s+bond)\b/i.test(fullHint)) {
    return hit(false, 'declarations.noScholarshipBond', 0.95);
  }
  if (/\bplease\s+only\s+apply\s+to\s+the\s+one\s+job\b/i.test(fullHint)) {
    return { value: null, confidence: 0.95, source: 'rule', rule: 'instruction_only_skip', abstained: true, reason: 'Instruction banner, not a question' };
  }
  if ((labelClean === 'website' || /\b(portfolio|personal website|other website|your website)\b/.test(fullHint)) && !/twitter|facebook|instagram|blog|password|login|username/.test(fullHint)) {
    return hit(p.portfolioUrl || p.website, 'personal.portfolioUrl', 0.97);
  }

  if (/\b(date of birth|birth.?date|\bdob\b)\b/.test(fullHint)) {
    const useIso = fType === 'date' || /yyyy-mm-dd/.test(fullHint);
    return hit(useIso ? (p.dateOfBirthIso || '2004-07-02') : (p.dateOfBirth || '02/07/2004'), 'personal.dateOfBirth', 0.98);
  }
  if (/\bpan\b.*\b(card|number|id)\b|^pan$/.test(fullHint)) return hit(p.panNumber || facts.panNumber, 'personal.panNumber', 0.99);
  if (/\baadhaar|aadhar\b/.test(fullHint)) {
    return hit(/last.?4/.test(fullHint) ? (p.aadhaarLast4 || '4617') : (p.aadhaarNumber || facts.aadhaarNumber), 'personal.aadhaarNumber', 0.99);
  }

  if (/^(?:address\s*(?:line\s*)?2|apt\.?|apartment|suite|unit)(?:\s*[\/,&]\s*(?:apt\.?|apartment|suite|unit))?(?:\s*(?:number|num|no\.?|#))?\*?$/i.test(labelClean) || /\baddress\s*(?:line\s*)?2\b|\b(?:apt|apartment|suite|unit)\s*(?:#|no\.?|number)\b/i.test(labelClean)) {
    if (field.required) return hit('N/A', 'personal.addressLine2_na', 0.96);
    return { value: null, confidence: 0, source: 'rule', rule: 'personal.addressLine2_skip', optionMatch: null, abstained: true, reason: 'Optional Address Line 2 left empty instead of duplicating Address Line 1' };
  }
  if (/\b(?:home\s+)?mailing\s+address\b|\bpermanent\s+address\b|^address\b/.test(fullHint) && !/email|linkedin|github|website|url|postal|zip/.test(fullHint)) {
    return hit(p.address || `${p.city}, ${p.state}, ${p.country}`, 'personal.address', 0.96);
  }
  if (/\b(?:currently\s+)?reside\s+in\s+(?:the\s+)?(?:united\s+states(?:\s+or\s+canada)?|u\.?\s*s\.?(?:\s+or\s+canada)?|canada)\b/i.test(fullHint)) {
    return hit(false, 'personal.resideUsCanadaNo', 0.97);
  }
  if (/\b(?:in\s+which\s+)?state\s+or\s+province\b|\bstate\s*\/\s*province\b/i.test(fullHint)) {
    if (field.options?.length) {
      const m = [p.state || 'Karnataka', 'Not in the US', 'Not in US', 'Outside US/Canada', 'Outside the US', 'Not Applicable', 'International']
        .map((c) => matchOption(c, field.options, field))
        .find(Boolean);
      if (m?.option?.label) return hit(m.option.label, 'personal.state', 0.95);
    } else {
      return hit(p.state || 'Karnataka', 'personal.state', 0.95);
    }
  }
  const isLocationLabelOnly = /^(?:location(?:\s+city)?|current\s*location|city\s*\/\s*location|your\s*location|preferred\s*location)$/i.test(labelClean);
  if ((isLocationLabelOnly || /\b(current.?location|c[_-]?location|clocation|city of residence|city, state|where are you.*located|based out of|^location$)\b/.test(fullHint)) && !/sponsor|visa|authorized|remain\s+in/i.test(fullHint)) {
    return hit(facts.currentLocationOnForms || `${p.city}, ${p.state}, ${p.country}`, 'personal.location', 0.96);
  }
  // "Where are you based? (City, country, time zone)" free-text location.
  if (/\bwhere are you based\b/i.test(fullHint) && fType === 'textarea') {
    return hit(`${facts.currentLocationOnForms || `${p.city}, ${p.state}, ${p.country}`} (IST, UTC+5:30)`, 'personal.basedFreeText', 0.94);
  }
  if (/\b(?:u\.?\s*s\.?|american|united\s+states)\s+citizen(?:ship)?\b|\b(?:w-?2\s+status|work\s+on\s+(?:a\s+)?w-?2|public\s+trust\s+clearance)\b/i.test(fullHint)) {
    return hit(false, 'workAuthorization.usOnlyNo', 0.97);
  }
  if ((/^(?:country|country\/region)\b/.test(cleanQuestionText(field.label || '')) || field.id === 'country' || /\b(country\/region.*based|which country.*based|(?:in\s+)?what\s+country\s+(?:do|are)\s+you\b|country\s+(?:you\s+)?(?:currently\s+)?(?:live|reside)|where do you currently live|where is your current location|country of residence|citizenship|nationality|choose the country|what is your location|your location|are you based in)\b/.test(fullHint)) && !/phone|code|dial|authorized|sponsor/.test(fullHint)) {
    const opts = (field.options || []).map((o) => String((o && o.label) ?? (o && o.value) ?? o));
    const hasCountryOpt = opts.some((o) => /^(?:india|united states|afghanistan)$/i.test(o.trim()));
    if (opts.length >= 20 || hasCountryOpt || /country|nationality|citizenship/.test(fullHint)) {
      return hit(/citizenship|nationality/.test(fullHint) ? (p.citizenship || 'Indian') : (p.country || 'India'), 'personal.country', 0.96);
    }
    return hit(facts.currentLocationOnForms || `${p.city}, ${p.state}, ${p.country}`, 'personal.currentLocationOpt', 0.94);
  }
  if (/\bthis role is based in (?:bangalore|bengaluru)\b/i.test(fullHint) && field.options?.length) {
    return hit('Based in Bangalore', 'personal.basedInBangaloreChoice', 0.96);
  }
  if (/\b(city|town)\b/.test(fullHint) && !/relocat|prefer/.test(fullHint)) return hit(p.city, 'personal.city', 0.96);
  if (/\b(state|province|region)\b/.test(fullHint)) {
    if (/\bus state\b|state will you (?:be working|work|relocate)/i.test(fullHint) && !/\bindia\b/.test(fullHint)) {
      return { value: null, confidence: 0, source: 'rule', rule: 'personal.usState_abstain', optionMatch: null, abstained: true, reason: 'US-state question but candidate is India-based' };
    }
    if (/\bregion\b/i.test(fullHint) && (field.options?.length || field.widget === 'combobox' || ['select', 'combobox'].includes(fType))) {
      if (field.options?.length) {
        const regPick = ['India', 'APAC', 'Asia', 'Asia-Pacific', 'AMER', p.state].find((r) => r && matchOption(r, field.options, field));
        if (regPick) return hit(regPick, 'personal.region', 0.95);
      }
      if (/\b(?:located|based|reside|live|currently)\b/i.test(fullHint)) {
        return hit('APAC', 'personal.region', 0.93);
      }
    }
    return hit(p.state, 'personal.state', 0.96);
  }
  if (/\b(postal|zip|pin.?code|pincode)\b/.test(fullHint)) return hit(p.postalCode, 'personal.postalCode', 0.98);
  if (/\b(street address|permanent address|residential address|mailing address|full address|^address$)\b/.test(fullHint)) return hit(p.address, 'personal.address', 0.96);

  // Residency yes/no questions: answer ONLY from geography, never from the
  // hybrid QA bank (it once answered "Do you live in Texas?" Yes via the
  // "do you currently live in india" bank entry - WAVE-107 bugfix).
  if (/\b(?:live|lives|reside|residing|based|located|local to)\b/i.test(fullHint) && !/\b(?:what|which)\s+country\b/i.test(fullHint) && !/\b(?:stem|degree|bachelor|master|project|cloud|ai|web|role|team)\s+based\b|\bbased\s+(?:bachelor|master|degree|stem|on|upon)\b/i.test(fullHint) && (field.options?.length || fType === 'radio' || field.widget === 'combobox' || ['select', 'combobox'].includes(fType)) && !/work|authorized|sponsor|legally/.test(fullHint)) {
    if (/\b(?:india|bangalore|bengaluru|karnataka)\b/i.test(fullHint)) return hit(true, 'personal.livesInIndia', 0.97);
    if (/\b(?:hyderabad|mumbai|pune|chennai|delhi|ncr|noida|gurgaon)\b/i.test(fullHint)) {
      return hit(/\b(relocat|willing|open to|commute)\b/i.test(fullHint), 'personal.otherIndianCityCheck', 0.94);
    }
    if (/\b(?:texas|tx|california|ca\b|new york|ny\b|canada|canadian|united states|usa|u\.s\.|uk\b|united kingdom|britain|england|london|europe|germany|france|spain|netherlands|singapore|australia|dubai|uae|qatar|saudi|philippines|manila|poland|portugal|ireland|romania|mexico|brazil|japan|korea|israel)\b/i.test(fullHint) || /,\s*(?:AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|IA|ID|IL|IN|KS|KY|LA|MA|MD|ME|MI|MN|MO|MS|MT|NC|ND|NE|NH|NJ|NM|NV|NY|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VA|VT|WA|WI|WV|WY)\b/i.test(fullHint)) {
      return hit(false, 'personal.livesOutsideTargetGeo', 0.96);
    }
    return { value: null, confidence: 0, source: 'rule', rule: 'personal.residency_abstain', optionMatch: null, abstained: true, reason: 'Residency question without recognized geography' };
  }

  // Niche-industry expertise yes/no: candidate background (candidate.json) is
  // software/data only, so any NON-tech industry expertise question is
  // honestly No. Tech-industry phrasings are skipped for other rules.
  if (/industry expertise/i.test(fullHint) && (field.options?.length || field.widget === 'combobox' || ['select', 'combobox'].includes(fType)) && !/software|technolog|saas|fintech|e-?commerce|data|\bai\b|machine learning|cloud|engineer/i.test(fullHint)) {
    return hit(false, 'profile.industryExpertiseNo', 0.85);
  }

  // Friends/relatives at the company + prior employment at the company:
  // candidate history (candidate.json) contains only Morgan Stanley, so any
  // other-employer question is honestly No.
  if (/\b(?:friends?|relatives?|family|personal relationships?)\b/i.test(fullHint) && /\b(?:work|working|employed|employ|organization|company|board|executive)\b/i.test(fullHint) && (field.options?.length || fType === 'radio' || fType === 'text' || field.widget === 'combobox' || ['select', 'combobox'].includes(fType))) {
    return hit(fType === 'text' && !field.options?.length ? 'No' : false, 'personal.noRelativesAtCompany', 0.95);
  }
  if (/\b(?:been\s+)?(?:previously|ever|past)\s+employed\b|\bemployed\s+by\b|\bpreviously\s+(?:worked|employed)\b/i.test(fullHint) && !/morgan\s+stanley/i.test(fullHint) && (field.options?.length || field.widget === 'combobox' || ['select', 'combobox'].includes(fType))) {
    return hit(false, 'personal.notPrevEmployed', 0.94);
  }

  // Board membership / company director: candidate holds none (candidate.json).
  if (/\bboard member\b|\bcompany director\b|\bboard of directors\b/i.test(fullHint) && (field.options?.length || field.widget === 'combobox' || ['select', 'combobox'].includes(fType))) {
    return hit(false, 'personal.noBoardSeats', 0.94);
  }
  // Bot-check counting questions: "How many E's are in 17?" -> literal letter
  // count inside the quoted token (deterministic, no fabrication).
  const cntM = /how many\s+([a-z])\s*'?s?\s+(?:are|is)\s+in\s+"?([a-z0-9]+)"?/i.exec(fullHint);
  if (cntM) {
    const letter = cntM[1].toLowerCase();
    const token = cntM[2].toLowerCase();
    const count = [...token].filter((ch) => ch === letter).length;
    return hit(String(count), 'personal.letterCountBotCheck', 0.97);
  }
  // Education & marks
  // "What is your highest level of education?" degree pickers.
  if (/highest\s+(?:level\s+of\s+)?education/i.test(fullHint) && (field.options?.length || field.widget === 'combobox' || ['select', 'combobox'].includes(fType))) {
    return hit("Bachelor's degree", 'education.highestLevel', 0.94);
  }
  // Bachelor-degree yes/no + degree-level checkbox groups (grounded: candidate
  // holds a bachelor's from Chitkara University; docs learnings WAVE-107).
  if (/\bbachelor/.test(fullHint) && !/master|phd|doctorate|m\\.?tech\b/.test(fullHint) && !/\byear\b|\bgpa\b|\bcgpa\b|percent|university|college|school\b|which university/i.test(fullHint)) {
    const opts = (field.options || []).map((o) => String((o && o.label) ?? (o && o.value) ?? o).trim()).filter(Boolean);
    const yesNo = opts.length > 0 && opts.length <= 6 && opts.every((o) => /^(yes|no)\b/i.test(o));
    const isCombo = field.widget === 'combobox' || ['select', 'combobox'].includes(fType);
    const isMultiCb = Boolean(field.isMultiCheckbox || (field.name && field.name.endsWith('[]')));
    if (fType === 'checkbox') return hit(isMultiCb ? "Bachelor's degree" : true, 'education.bachelorsDegree', 0.94);
    if (yesNo) return hit(true, 'education.bachelorsYes', 0.94);
    if (opts.length) return hit("Bachelor's degree", 'education.bachelorsDegree', 0.94);
    if (fType === 'radio') return hit(String(field.choiceLabel || 'Yes'), 'education.bachelorsRadio', 0.94);
    if (!opts.length && isCombo && /\b(?:do you have|did you (?:earn|complete|obtain|graduate)|have you (?:completed|earned|obtained))\b/i.test(fullHint)) {
      return hit(true, 'education.bachelorsYesCombo', 0.92);
    }
  }
  // Notice-period / start-availability radio whose option text itself says Immediate.
  if (fType === 'radio' && /\bimmediate/i.test(String(field.choiceLabel || ''))) {
    return hit(String(field.choiceLabel), 'professional.noticeImmediateRadio', 0.94);
  }
  // Foreign-language proficiency (Spanish C1, French B2, etc.): candidate
  // speaks English + Hindi only (candidate.json) — honest No / Cero / None.
  if (/\b(?:spanish|french|german|portuguese|mandarin|chinese|japanese|korean|italian|dutch|arabic|russian)\b/i.test(fullHint) && /\b(?:level|proficiency|fluency|speak|speaking)\b/i.test(fullHint) && (field.options?.length || field.widget === 'combobox' || ['select', 'combobox'].includes(fType))) {
    if (field.options?.length) {
      const zeroPick = ['None', 'Zero', 'Cero', 'No', 'Not applicable', 'No proficiency'].find((c) => matchOption(c, field.options, field));
      if (zeroPick) return hit(zeroPick, 'personal.noForeignLanguage', 0.94);
    }
    return hit(false, 'personal.noForeignLanguage', 0.93);
  }
  if (/\bhindi\b/i.test(fullHint) && /\b(?:level|proficiency|fluency|speak|speaking)\b/i.test(fullHint)) {
    if (field.options?.length) {
      const hiPick = ['Native', 'Native or bilingual proficiency', 'Fluent', 'Bilingual', 'Proficient', 'Full professional proficiency'].find((c) => matchOption(c, field.options, field));
      if (hiPick) return hit(hiPick, 'personal.hindiFluent', 0.94);
    }
    return hit('Native', 'personal.hindiFluent', 0.94);
  }
  // English proficiency level pickers (including "conversational English level" / "speaking, reading and writing").
  if (/\benglish\b/.test(fullHint) && /\b(level|proficiency|fluency|classify your english|conversational english)\b/.test(fullHint) && field.options?.length) {
    const cefr = (field.options || []).map((o) => String((o && o.label) ?? (o && o.value) ?? o).trim()).filter((s) => /^[a-c][12]\b/i.test(s));
    if (cefr.length >= 3) {
      const c1 = cefr.find((s) => /^c1\b/i.test(s)) || cefr.find((s) => /^c2\b/i.test(s)) || cefr[cefr.length - 1];
      return hit(c1, 'professional.englishLevelCefr', 0.92);
    }
    for (const desired of ['Fluent', 'Full professional', 'Full professional proficiency', 'Professional working proficiency', 'Business fluent', 'Advanced', 'Proficient', 'Native or bilingual proficiency']) {
      const m = matchOption(desired, field.options, field);
      if (m) return { value: m.option.label, confidence: 0.9, source: 'deterministic', rule: 'professional.englishLevel', optionMatch: m, abstained: false };
    }
    return { value: null, confidence: 0, source: 'deterministic', rule: 'professional.englishLevel', optionMatch: null, abstained: true, reason: 'No English-level option matched fluent variants' };
  }
  // "What year did you graduate" phrasing (degree rule would otherwise shadow it).
  if (/\bwhat year\b|\byear of graduation\b|\byear did you (?:graduate|finish|complete)\b/.test(fullHint) && !/\b(employer|company|employment|work)\b/.test(fullHint)) {
    return hit(edu.graduationYear, 'education.graduationYear', 0.96);
  }
  if (/\b(school|university|college|institution)\b/.test(fullHint)) return hit(edu.school, 'education.school', 0.96);
  if (/\b(degree|qualification|education level)\b/.test(fullHint)) return hit(edu.degree, 'education.degree', 0.96);
  if (/\b(major|discipline|field of study|branch|specialization)\b/.test(fullHint)) return hit(edu.fieldOfStudy || edu.field, 'education.fieldOfStudy', 0.96);
  if (/\b(10th|tenth|ssc|class 10|xth)\b.*\b(%|percent|percentage|marks|score|cgpa|gpa)\b/.test(fullHint)) return hit(facts.tenthPercent, 'confirmedFacts.tenthPercent', 0.98);
  if (/\b(12th|twelfth|hsc|class 12|xiith)\b.*\b(%|percent|percentage|marks|score|cgpa|gpa)\b/.test(fullHint)) return hit(facts.twelfthPercent, 'confirmedFacts.twelfthPercent', 0.98);
  if (/\b(cgpa|gpa|grade point|graduation percentage)\b/.test(fullHint)) {
    return hit(/percent/.test(fullHint) ? facts.graduationPercent : edu.gpa, 'education.gpa', 0.97);
  }
  if (/\bgraduation.?year|year of passing\b/.test(fullHint) || (/\bend.?year|end\s+date\s+year\b/.test(fullHint) && !/\b(employer|company|employment|work)\b/.test(fullHint))) return hit(edu.graduationYear, 'education.graduationYear', 0.96);
  if (/\b(start|begin|from).{0,20}\byear\b/.test(fullHint)) {
    const isExp = /\b(employer|company|employment|work|job|experience|cards\[)\b/.test(fullHint);
    return hit(isExp ? String(exp.startDate || '2025-08').slice(0, 4) : String(edu.startYear || edu.startDate || '2022').slice(0, 4), isExp ? 'experience.startYear' : 'education.startYear', 0.95);
  }
  if (/\b(start|begin|from).{0,20}\bmonth\b/.test(fullHint)) {
    return hit('August', 'education_or_exp.startMonth', 0.94);
  }
  if (/\b(end|graduation|completion|finish|to).{0,20}\byear\b/.test(fullHint)) {
    const isExp = /\b(employer|company|employment|work|job|experience|cards\[)\b/.test(fullHint);
    return hit(isExp ? String(exp.endDate || '2026-08').slice(0, 4) : String(edu.graduationYear || edu.endDate || '2026').slice(0, 4), isExp ? 'experience.endYear' : 'education.graduationYear', 0.95);
  }
  if (/\b(end|graduation|completion|finish|to).{0,20}\bmonth\b/.test(fullHint)) {
    return hit('August', 'education_or_exp.endMonth', 0.94);
  }
  if (/\bcodeforces\b/.test(fullHint)) return hit(facts.codeforcesRating, 'confirmedFacts.codeforcesRating', 0.98);
  if (/\bcodechef\b/.test(fullHint)) return hit(facts.codechefRating, 'confirmedFacts.codechefRating', 0.98);

  // Employment history, dates, second-employer ordinal guard, notice & salary
  if (/\b(?:second|2nd|third|3rd|prior to last)\b/.test(fullHint) && /\b(employer|company|job title|title|start date|end date|reason|discharged|resign)\b/.test(fullHint)) {
    return hit(/\b(discharged|resign)\b/.test(fullHint) ? false : 'N/A', 'experience.secondEmployerNotApplicable', 0.94);
  }
  if (/\bstart.?date\b/.test(fullHint) && /\b(employer|company|employment|work)\b/.test(fullHint) && !/\b(available|earliest|desired|preferred|anticipated|target|if you join|join our|start working)\b/.test(fullHint)) {
    const sd = exp.startDate || '2025-08';
    return hit(fType === 'date' && /^\d{4}-\d{2}$/.test(sd) ? `${sd}-01` : sd, 'experience.startDate', 0.94);
  }
  if (/\bend.?date\b/.test(fullHint) && /\b(employer|company|employment|work)\b/.test(fullHint)) {
    const ed = exp.endDate || '2026-08';
    const fullEd = facts.lastWorkingDate || prof.lastWorkingDate || `${ed}-10`;
    return hit(fType === 'date' ? fullEd : ed, 'experience.endDate', 0.94);
  }
  if (/\b(?:job|role|work|primary)\s+responsibilities\b|\bwhat are\/were your.*responsibilities\b/.test(fullHint)) {
    return hit(exp.description || prof.summary, 'experience.description', 0.93);
  }
  if (/\b(reason for leaving|reason for seeking)\b/.test(fullHint)) {
    return hit('Fixed-term apprenticeship completed in August 2026', 'experience.reasonForLeaving', 0.91);
  }
  if (/\b(discharged|asked to resign)\b/.test(fullHint)) {
    return hit(false, 'experience.neverDischarged', 0.95);
  }
  if (/\bdrivers?(?:'?s|\s+s)?\s+licen[cs]e\b/i.test(fullHint)) {
    return hit(false, 'personal.driversLicenseNo', 0.95);
  }
  if (/\b(?:lift|carry)\b.*\b(?:\d+\s*(?:lbs?|pounds?)|heavy)\b/i.test(fullHint)) {
    return hit(false, 'personal.liftingNo', 0.95);
  }
  if (/\b(?:possess|have|hold|any)\b.*\b(?:azure|aws|gcp|google\s+cloud|cloud|security)\s+certifications?\b/i.test(fullHint)) {
    if (field.options?.length && matchOption('None', field.options, field)) return hit('None', 'certifications.none', 0.95);
    return hit(field.options?.length ? false : 'None', 'certifications.none', 0.95);
  }
  if (/\b(?:nature\s+of\s+(?:the\s+)?violations?|any\s+violations?)\b/i.test(fullHint)) {
    return hit('N/A', 'workAuthorization.noViolations', 0.95);
  }
  if (/\bworked\s+(?:at|for|with)\s+(?:a\s+|an\s+|the\s+)?[a-z0-9.&_-]{2,30}\s+in\s+the\s+past\b/i.test(fullHint) && !/morgan\s+stanley/i.test(fullHint)) {
    return hit(false, 'workAuthorization.formerEmployee', 0.94);
  }
  if (/\bpessoa\s+com\s+defici/i.test(fullHint)) {
    return hit(field.options?.length ? false : 'Não aplicável', 'eeo.disabilityPt', 0.94);
  }
  if (!/\b(?:answer|application|disclos|this form)\b/i.test(fullHint) && /\b(?:use|using|experience with)\b.*\b(?:ai\s+(?:platforms?|tools?)|ai-assisted\s+dev|copilot|cursor|chatgpt|claude)\b/i.test(fullHint)) {
    if (field.options?.length) {
      const mYes = matchOption('Yes, regularly', field.options, field) || matchOption('Yes', field.options, field);
      return hit(mYes?.option?.label || true, 'skills.aiToolsUsage', 0.94);
    }
    return hit(
      fType === 'checkbox' || fType === 'radio'
        ? true
        : 'Yes, I use AI coding and evaluation tools (GitHub Copilot, Cursor, Claude, ChatGPT) daily for development, debugging, and test automation.',
      'skills.aiToolsUsage',
      0.94,
    );
  }
  if (/\bmanaging\s+linux\s+systems?\b.*\b(?:monitoring|elk|prometheus|grafana|splunk|new relic)\b/i.test(fullHint)) {
    return hit(true, 'skills.linuxMonitoring', 0.92);
  }
  if (/^(?:ai evaluation|api integration\s*(?:&|and)?\s*automation|workflow design|workflow creation and optimization|machine learning support|data analysis and reporting|data validation and quality assurance|data organization and cleaning|analytic interpretation|predictive analytics)$/i.test(labelClean)) {
    return hit(true, 'skills.verifiedCapability', 0.93);
  }
  if (/^(?:standard compliance|data labelling and annotation|data annotation|advanced nlp annotation|proofreading|editing|quality rating|data entry|keyword research and tagging|image\s*(?:&|and)?\s*video tagging|social media engagement|insights generation|taxonomy development|large-scale project management)$/i.test(labelClean)) {
    return hit(false, 'skills.unverifiedNonCoreCapability', 0.92);
  }
  if (!/\b(?:sms|text\s*messag|whatsapp|marketing|promotional)\b/i.test(fullHint) && /\bspecifically be advised\b.*\binterviews?\b|\binterview(?:s)?\s+(?:conducted|process).*\bopt\b|\brecord(?:ed|ing)\b.*\binterviews?\b/i.test(fullHint)) {
    if (field.options?.length) {
      const mOpt = matchOption('Opt in', field.options, field) || matchOption('Yes', field.options, field);
      if (mOpt?.option?.label) return hit(mOpt.option.label, 'declarations.interviewConsentOptIn', 0.94);
    }
    return hit('Opt in', 'declarations.interviewConsentOptIn', 0.93);
  }
  if (/\b(opt[\s-]?in|consent|receive|subscribe)\b.*\b(text\s*messag|sms|whatsapp)\b|\b(?:receive|provide you)\s*(?:text|sms|whatsapp)\b|\btext\/sms updates\b|\bsms[-_ ]?(?:consent|opt|updates?)\b|\bsmsconsent\b/i.test(fullHint)) {
    const isMarketing = /\b(marketing|promotional|newsletter|commercial|special\s+offers|advertising)\b/i.test(fullHint);
    const isApplicationJourney = /\b(?:(?:your|this|the)\s+application(?:\s+(?:journey|status|updates?|process))?|application\s*(?:journey|status|updates?|process)|interview)\b/i.test(fullHint);
    if (isMarketing || candidate.applicationPreferences?.smsOptOut === true || (candidate.applicationPreferences?.marketingConsent === false && !isApplicationJourney)) {
      return hit(false, 'preferences.smsOptOut', 0.94);
    }
    if (isApplicationJourney && candidate.recruitmentPrivacyConsent === true) {
      return hit(true, 'candidate.recruitmentPrivacyConsent', 0.94);
    }
    return hit(false, 'preferences.smsOptOut', 0.94);
  }
  if (/\b(?:email me about other job|other job openings|considered? for other|consider\s+(?:you|me|your\s+application)\s+for\s+(?:other|future|similar))\b/.test(fullHint)) {
    return hit(true, 'declarations.consent', 0.95);
  }
  if (/\bdid you know about\b.*\bbefore\b/i.test(fullHint)) return hit(false, 'referral.didNotKnowBefore', 0.92);
  if (/\bhow did you (?:hear|learn|find|come to know)\b|\breferral source\b/.test(fullHint)) return hit('LinkedIn', 'candidate.referralSources', 0.94);
  if (/\bavoid actual or perceived impairment\b|\bconflict of interest\b/.test(fullHint)) return hit(false, 'declarations.conflict', 0.95);
  if (/\breferr?ed\b.*\bwho\b|\bwho referr?ed\b|\breferrer'?s?\s*name\b/.test(fullHint)) {
    return hit('N/A', 'referral.notReferredName', 0.94);
  }
  if (/\b(?:currently\s+)?employed\s+by\s+(?:a\s+)?(?:client|partner|competitor|customer)\b|\bpartner\s+or\s+customer\s+of\b|\bcurrent\s+user\s+of\b.{0,45}\bsuite\b|\bhave\s+used\s+in\s+the\s+past\b.{0,45}\b(?:suite|products)\b/i.test(fullHint)) {
    return hit(false, 'declarations.notPartnerClientCompetitorOrUser', 0.94);
  }
  if (/\bdeferred compensation\b/i.test(fullHint) && !field.options?.length && ['text', 'textarea'].includes(fType)) {
    return hit('N/A', 'conditional.notApplicable', 0.94);
  }
  if (/\bdeferred compensation\b|\bemployment agreements?\b|\bpost.?employment\b|\brestrictive covenants?\b|\bother\s+restrictions\s+that\s+would\s+prevent\b/i.test(fullHint)) {
    return hit(false, 'workAuthorization.noRestrictions', 0.94);
  }
  if (/^(?:if\s+(?:you\s+)?(?:answered|selected|checked)\s+['"]?yes['"]?|if\s+yes\b|if\s+applicable\b)/i.test(labelClean) && !field.options?.length && !['checkbox', 'radio', 'select'].includes(fType) && !/how soon|start|notice|salary|compensation/i.test(labelClean)) {
    if (field.required === false || /\(optional\)/i.test(labelClean)) {
      return { value: null, confidence: 0, source: 'rule', rule: 'conditional.optional_skip', optionMatch: null, abstained: true, reason: 'Optional "If yes" follow-up left blank instead of filling boolean' };
    }
    return hit('N/A', 'conditional.notApplicable', 0.94);
  }
  if (/\b(?:if\s+(?:you\s+)?(?:answered|selected|checked)\s+['"]?yes['"]?(?:\s+above|\s+to\s+the\s+above)?|if\s+applicable)\b[,\s:]*(?:please\s+)?(?:provide|describe|list|specify|explain|state)\b/i.test(labelClean) && !/how soon|start|notice|salary|compensation/i.test(labelClean)) {
    return hit('N/A', 'conditional.notApplicable', 0.94);
  }
  if (/^(?:please\s+specify|specify\s+(?:here|below|details)|if\s+other,?\s*(?:please\s+)?specify)$/i.test(labelClean) && !field.options?.length && !/salary|compensation|notice|start/i.test(fullHint)) {
    return hit('N/A', 'conditional.pleaseSpecify', 0.91);
  }
  if (/\b(current company|current employer|present employer|where do you currently work)\b/.test(fullHint) && !/\b(start date|end date|reason|discharged|resign|title|agreement|restriction|notice|how soon|availab|join)\b/.test(fullHint)) {
    return hit(/last|most recent/.test(fullHint) ? exp.company : (prof.currentCompany || 'Unemployed'), 'professional.currentCompany', 0.92);
  }
  if (/\b(most recent company|previous employer|previous company|employer name)\b/.test(fullHint) && !/\b(start date|end date|reason|discharged|resign|title)\b/.test(fullHint)) return hit(exp.company, 'experience.company', 0.92);
  if (/^(?:current|job|recent|position|role|work)?\s*title$|\b(?:current|job|recent|previous)\s+title\b|\bdesignation\b/i.test(labelClean)) {
    const salOpts = (field.options || []).map((o) => String((o && o.label) ?? (o && o.value) ?? o));
    if (salOpts.some((o) => /^(?:mr|mrs|ms|dr|mx)\.?$/i.test(o.trim()))) return hit('Mr', 'personal.salutationTitle', 0.95);
    return hit(exp.title, 'experience.title', 0.94);
  }
  if (/currently serving notice/i.test(fullHint)) {
    // Grounded: candidate is available immediately (noticePeriodText=Immediate), so they are NOT serving notice.
    if (field.options?.length) return hit(matchOption('No', field.options, field) ? 'No' : false, 'professional.servingNoticeNo', 0.96);
    return hit('No', 'professional.servingNoticeNo', 0.96);
  }
  if (/\b(notice.?period|how\s+much\s+notice|notice\s+(?:do\s+you\s+need|needed|to\s+provide|required|you\s+(?:can|need|have\s+to)\s+give)|how soon (?:can you|you can|will you|you will) (?:join|start)|when (?:can you|you can|will you|you will|could you) (?:start|join|be available(?:\s+to\s+(?:join|start))?)|availabilit?y to join|available to (?:join|start)|days notice|earliest (?:start|available|joining)|(?:target|desired|preferred|anticipated|available)\s+start\s+date)\b/.test(fullHint)) {
    if (fType === 'date' || /\bstart\s+date\b/.test(fullHint)) return hit(new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10), 'professional.noticeDate', 0.94);
    if (field.options?.length || fType === 'radio') return hit('Immediate', 'professional.noticePeriodOptions', 0.96);
    if (/\bdays|numeric|number|months|weeks\b/.test(fullHint) || fType === 'number') return hit('0', 'professional.noticePeriodDays', 0.97);
    return hit('Immediate (0 days notice period; available right away)', 'professional.noticePeriodText', 0.94);
  }
  // Additional high-frequency ATS compliance, Morgan Stanley history, and preferences
  if (/\b(?:va\s+id|veterans?\s+affairs\s+id|enrolled\s+member\s+of\s+the\s+seneca)\b/i.test(fullHint)) {
    if (field.options?.length) {
      const mNo = ['I do not have a VA ID', 'No', 'Not applicable'].find((c) => matchOption(c, field.options, field));
      if (mNo) return hit(mNo, 'personal.vaIdNo', 0.95);
    }
    return hit(false, 'personal.vaIdNo', 0.95);
  }
  if (/\b(?:salary|compensation)\s+period\b|\bchoose your salary period\b/i.test(fullHint)) {
    const pickPer = ['Annual', 'Yearly', 'Year', 'Per Year'].find((c) => !field.options?.length || matchOption(c, field.options, field)) || 'Annual';
    return hit(pickPer, 'professional.salaryPeriodAnnual', 0.94);
  }
  if (/^\s*gross or net\s*\??$/i.test(labelClean)) {
    return hit('Gross', 'professional.salaryGross', 0.94);
  }
  if (/\bcurrency\b.*\b(?:salary|compensation|expectation)\b|\bselect the currency\b/i.test(fullHint)) {
    return hit('INR', 'professional.salaryCurrency', 0.95);
  }
  if (/\b(?:industry|sector)\b.*\b(?:last|previous|current|recent)\s+(?:organization|company|employer)s?\b|\b(?:current|previous)\s+industry\b/i.test(fullHint)) {
    if (field.options?.length) {
      const indPick = ['Financial Services', 'FinTech', 'Banking', 'Information Technology', 'Technology', 'Software'].find((c) => matchOption(c, field.options, field));
      if (indPick) return hit(indPick, 'experience.industry', 0.93);
    }
    return hit('Financial Services / Information Technology', 'experience.industry', 0.93);
  }
  if (/\bsize of your (?:latest|last|most recent) organization\b|\bcompany size\b/i.test(fullHint) && field.options?.length) {
    const szPick = ['10,000+', '5,000+', '1,000+', '500+'].find((c) => matchOption(c, field.options, field));
    if (szPick) return hit(szPick, 'experience.orgSize', 0.92);
  }
  if (/\bwhat capacity did you work in\b/i.test(fullHint) && field.options?.length) {
    const capPick = ['Individual contributor', 'Individual Contributor', 'IC'].find((c) => matchOption(c, field.options, field));
    if (capPick) return hit(capPick, 'experience.icCapacity', 0.93);
  }
  if (/\bhow should we communicate with you\b/i.test(fullHint)) {
    return hit(field.options?.length ? (matchOption('Email', field.options, field)?.option?.label || 'Email') : 'Email', 'preferences.communicateEmail', 0.94);
  }
  if (/\b(?:itar|international traffic in arms|u\.?\s*s\.?\s*(?:citizen|lawful permanent resident|refugee|asylee)|export control regulations)\b/i.test(fullHint) && !/\bprivacy\b/i.test(fullHint)) {
    return hit(false, 'workAuthorization.itarUsPersonNo', 0.95);
  }
  if (/\b(?:affinity or consanguinity|government officials?)\b/i.test(fullHint)) {
    return hit(false, 'declarations.conflict', 0.95);
  }
  if (/\bglobally distributed engineering team\b.*\bcommunicating primarily in english\b/i.test(fullHint)) {
    return hit(true, 'experience.distributedEnglishTeamYes', 0.94);
  }
  if (/\bfull[\s-]?time\s+or\s+(?:a\s+)?part[\s-]?time\b|\bemployment\s+type\b|\bposition\s+type\b/i.test(fullHint)) {
    return hit('Full-time', 'professional.fullTime', 0.95);
  }
  if (/\b(?:open\s+to|comfortable\s+(?:working|with)|interested\s+in|willing\s+to\s+work)\b.*\bcontract(?:\s+(?:roles?|positions?|basis|engagements?|work))?\b/i.test(fullHint)) {
    return hit(true, 'confirmedFacts.openToContract', 0.94);
  }
  if (/\b(?:total|overall|relevant)\s+(?:professional|work|industry)?\s*experience\b/i.test(fullHint)) {
    return hit(prof.totalYearsExperience ?? 1, 'professional.totalExperience', 0.95);
  }
  if (/\bless than 1 year of full.?time\b/i.test(fullHint)) return hit(false, 'professional.completedOneYearApprenticeship', 0.9);
  if (/\bactive student or have graduated\b|\bhave you graduated\b/i.test(fullHint)) {
    return hit(field.options?.length ? 'Graduated' : 'Graduated (2026)', 'education.graduated2026', 0.93);
  }
  if (/\bweekdays per week\b/i.test(fullHint)) return hit(String(prof.officeAttendance?.maxDaysPerWeek || 5), 'professional.maxWeekdays', 0.94);
  if (/\bwhat\s+(?:speaking\s+)?language\(?s\)?\s+(?:can you speak|are you fluent in)\b|\blanguages? (?:do|can) you speak\b|\bfluent\b.*\bother\s+than\s+english\b|\bfluent\s+languages?\b|\bproficient\s+in\s+any\s+other\s+languages?\b|\b(?:indicate|list)\s+(?:the\s+)?languages?\s+(?:that\s+)?you\s+speak\b/i.test(fullHint)) {
    if (field.options?.length) {
      if (/\bother\s+than\s+english\b/i.test(fullHint)) {
        const langPick = ['Hindi', 'Hindustani', 'None'].find((candLang) => matchOption(candLang, field.options, field));
        if (langPick) return hit(langPick, 'personal.otherLanguagesFluent', 0.94);
      }
      if (matchOption('English', field.options, field)) return hit('English', 'personal.languages', 0.94);
      if (matchOption('Hindi', field.options, field)) return hit('Hindi', 'personal.languages', 0.94);
    }
    return hit(/\bother\s+than\s+english\b/i.test(fullHint) ? 'Hindi' : 'English, Hindi', 'personal.languages', 0.94);
  }
  if (/\b(?:contact center|bpo|customer support|customer service)\b.*\b(?:experience|how long|proficien)/i.test(fullHint)) {
    return hit(field.options?.length ? (matchOption('None', field.options, field) ? 'None' : false) : '0', 'professional.noBpoExperience', 0.92);
  }
  if (/\b(base\s*salary\s*currency|last\s*bonus\s*currency|salary\s*currency|compensation\s*currency)\b|\bcurrency\b.*\b(?:salary|compensation|expectation|pay)\b/i.test(fullHint)) {
    return hit(prof.salaryCurrency || 'INR', 'professional.salaryCurrency', 0.96);
  }
  if (/\b(last\s*bonus|variable\s*pay|annual\s*bonus)\b/i.test(fullHint) && !/currency/i.test(fullHint)) {
    return hit(String(facts.lastVariablePayINR ?? 0), 'confirmedFacts.lastVariablePayINR', 0.95);
  }
  if (/\b(?:if (?:you answered )?yes|if applicable),?\s*(?:please )?(?:provide|describe|list|specify|explain)/i.test(labelClean) && !/how soon|start|notice|salary|compensation/i.test(labelClean)) {
    return hit('N/A', 'conditional.notApplicable', 0.9);
  }
  if (/\b(ctc|salary|compensation|remuneration|pay expectation|desired pay|current pay)\b/.test(fullHint) && !/currency/i.test(fullHint)) {
    return hit(formatSalaryValue(fullHint, fType, facts, prof), 'professional.salary', 0.95);
  }

  // Country-aware work authorization & sponsorship
  if (/\bu\.?s\.?\s*person|american citizen|us citizen\b/.test(fullHint)) return hit(Boolean(facts.usPerson), 'confirmedFacts.usPerson', 0.98);
  if (/\boci\b|overseas citizen of india/.test(fullHint)) return hit(Boolean(facts.ociCardholder), 'confirmedFacts.ociCardholder', 0.98);
  if (/\b(sponsor|visa sponsorship|require.*sponsorship|work permit)\b/.test(fullHint)) {
    const needsSponsor = ctxLoc.target === 'foreign';
    return hit(needsSponsor, `auth.sponsorship_${ctxLoc.target}`, 0.94);
  }
  if (/\b(legally (?:authorized|eligible)|authorized to work|eligible (?:to work|for employment)|right to work|work authorization|work eligibility)\b/.test(fullHint)) {
    const qForeignWork = /\b(?:in|within|for)\s+(?:the\s+)?(?:u\.?\s*s\.?|united\s+states|usa|u\.?\s*k\.?|united\s+kingdom|canada|australia|germany|europe|eu|singapore|ireland|uae|dubai|netherlands|france|spain|japan)\b/i.test(fullHint) && !/\bindia\b/i.test(fullHint);
    const authorized = qForeignWork ? false : ctxLoc.target === 'india';
    return hit(authorized, `auth.authorized_${qForeignWork ? 'foreign_q' : ctxLoc.target}`, 0.95);
  }

  // Compliance / background / consent / EEO / referrals
  if (/\b(18 years|at least 18|age of majority|legally an adult)\b/.test(fullHint)) return hit(Boolean(candidate.adult ?? true), 'candidate.adult', 0.98);
  if (/\b(high school diploma|ged|secondary school)\b/.test(fullHint) && /\b(have|completed|equivalent|at least)\b/.test(fullHint)) return hit(true, 'education.highSchoolEquivalent', 0.96);
  if (/\b(worked.*before|former employee|previously employed|ever been employed|employed (?:with|by|at).*before|(?:ever|previously)\s+applied|previously worked|interned with|current or previous\s+(?:[\w-]+\s+){0,3}employee|current\s+(?:[\w-]+\s+){0,3}employee|former\s+(?:[\w-]+\s+){0,3}(?:employee|associate|associate\b))\b/.test(fullHint)) return hit(false, 'workAuthorization.formerEmployee', 0.93);
  if (/\b(relative|family member|friend working|personal relationship|conflict of interest|government official|public official|politically exposed|know,? or are you related to|know anyone (?:at|who works))\b/.test(fullHint)) {
    return hit(false, 'declarations.conflict', 0.95);
  }
  if (/\b(non.?compete|restrictive covenant|felony|criminal conviction|active\s+(?:security\s+)?clearance|security\s+clearance)\b/.test(fullHint)) return hit(false, 'workAuthorization.legalClean', 0.95);
  const isNarrativeEssayPrompt = /\b(?:describe|walk us through|tell us|share (?:an?|your)|explain how|give an example|how (?:did|do|would) you|built|shipped|architected|designed|evaluation|latency|rag|fine.?tun)\b/i.test(fullHint) && !/^(?:are you|do you|did you|will you|have you|can you|would you|if yes)\b/i.test(labelClean);
  const isAiUsageDisclosureQ = !isNarrativeEssayPrompt && (
    /\b(?:ai.?generated|used ai to answer)\b/i.test(fullHint) ||
    (/\b(?:llm|chatgpt|ai tools?|generative ai)\b/i.test(fullHint) && /\b(?:did you use|have you used|are you using|did you|whether you used|disclose|disclosure|policy|generate your answers?)\b/i.test(fullHint))
  );
  if (isAiUsageDisclosureQ) return hit(facts.llmGeneratedAnswerDisclosure || 'No', 'confirmedFacts.llmDisclosure', 0.95);
  if (!isNarrativeEssayPrompt && /\b(crypto|cryptocurrency)\b/.test(fullHint)) return hit(true, 'confirmedFacts.crypto', 0.93);
  if (!isNarrativeEssayPrompt && (/\b(privacy|gdpr|data processing|personal data|data protection|data transfer|terms and conditions|background check|i certify|i declare|acknowledge|consent to retain|talent pool|talent community|read and understand|export control)\b/.test(fullHint) || /\bconsider\s+(?:you|me|your\s+application)\s+for\s+(?:other|future|similar)\s+(?:opportunities|roles|positions)\b/.test(fullHint))) {
    return hit(true, 'declarations.consent', 0.95);
  }
  // Foreign-only immigration status selector (e.g. Singapore/Hong Kong applicants only -> N/A or Foreigner)
  if (/\bimmigration\s+status\b/i.test(fullHint) && /\b(?:singapore|hong\s+kong|uk|eu|europe|canada|australia|united\s+states|us)\b/i.test(fullHint) && !/\bindia\b/i.test(fullHint)) {
    if (field.options?.length) {
      const pick = ['N/A', 'Not applicable', 'Foreigner', 'Other'].find((c) => matchOption(c, field.options, field));
      if (pick) return hit(pick, 'auth.foreignImmigrationStatusNa', 0.95);
    }
    return hit('N/A', 'auth.foreignImmigrationStatusNa', 0.94);
  }
  // Related-field years experience (including internships) -> numeric 1 so range options (0-1, 1-2) match cleanly
  if (/\byears?\s+(?:of\s+)?experience\b.*\brelated\s+field\b|\brelated\s+field\b.*\byears?\b/i.test(fullHint)) {
    return hit(String(prof.totalYearsExperience ?? 1), 'professional.relatedFieldYears', 0.95);
  }
  // High agency / ownership and practical assessment willingness
  if (/\b(?:high\s+agency|ownership)\b/i.test(fullHint) && /\b(?:thrive|comfortable|are you)\b/i.test(fullHint)) {
    return hit(true, 'declarations.highAgencyYes', 0.94);
  }
  if (/\bwilling\s+to\s+(?:take|complete)\b.*\b(?:assessment|coding\s+(?:test|challenge)|technical\s+test|take[- ]home|exercise)\b/i.test(fullHint)) {
    return hit(true, 'declarations.assessmentYes', 0.95);
  }
  // Grounded multi-checkbox domains / subdomains / languages / cloud / office locations
  if (fType === 'checkbox' && field.choiceLabel) {
    const multiHit = resolveGroundedMultiCheckbox(labelClean, field.choiceLabel, candidate);
    if (multiHit) return hit(multiHit.matched, multiHit.rule, 0.93);
  }
  // Office / preferred location multi-checkboxes: only select India / Bengaluru / Bangalore / Remote
  if (fType === 'checkbox' && field.choiceLabel && /\b(?:preferred\s+.*office\s+location|locations?)\b/i.test(labelClean)) {
    const cl = String(field.choiceLabel || '');
    return hit(/\b(?:bengaluru|bangalore|india|remote)\b/i.test(cl), 'location.preferredOfficeCheckbox', 0.92);
  }
  // Cloud platform checkboxes / text grounded strictly in candidate.json skills (Azure Snowflake, GCP; NOT AWS)
  if (/\bcloud\s+(?:infrastructure\s+)?platforms?\b/i.test(fullHint) && /\b(?:worked|experience|used|familiar)\b/i.test(fullHint)) {
    if (fType === 'checkbox' && field.choiceLabel) {
      const cl = String(field.choiceLabel || '');
      return hit(/\b(?:azure|gcp|google\s+cloud)\b/i.test(cl), 'skills.cloudPlatformCheckbox', 0.94);
    }
    return hit('Azure (Azure Snowflake), GCP', 'skills.cloudPlatforms', 0.92);
  }
  // Research papers / publications / patents / Google Scholar / arXiv / ORCID (honest grounded answer: none published)
  if (/\b(?:research\s+papers?|publications?|published\s+(?:papers?|work|articles?)|google\s+scholar|arxiv|orcid|ssrn|patents?|peer[- ]reviewed|conference\s+papers?|journal\s+articles?)\b/i.test(fullHint)) {
    if (fType === 'textarea' || (/\b(?:list|link|share|describe|tell\s+us)\b/i.test(fullHint) && !field.options?.length && fType !== 'checkbox' && fType !== 'radio')) {
      return hit('No published peer-reviewed research papers or patents yet. My public engineering work includes a merged MediaWiki core pull request (Wikimedia Road to Wiki Cohort 1) and shipped open-source projects at https://shivammahajan.com/projects/.', 'confirmedFacts.publicationsHonest', 0.93);
    }
    if (field.options?.length || fType === 'radio' || fType === 'checkbox') {
      return hit(false, 'confirmedFacts.noPublications', 0.94);
    }
    return hit('None', 'confirmedFacts.noPublications', 0.94);
  }
  // Unlisted graphic-design / publishing tools checkboxes (not in candidate.json skills)
  if (fType === 'checkbox' && /^(?:indesign|adobe\s+indesign|framemaker|powerpoint|illustrator|adobe\s+illustrator|photoshop|adobe\s+photoshop|figma|canva|coreldraw|quarkxpress)$/i.test(cleanQuestionText(field.choiceLabel || labelClean))) {
    return hit(false, 'skills.designToolNotListed', 0.92);
  }
  if (/\b(gender|sex)\b/.test(fullHint) && !/orientation/.test(fullHint)) return hit(eeo.gender || 'Male', 'eeo.gender', 0.96);
  if (/\b(race|ethnicity|hispanic|latino)\b/.test(fullHint)) return hit(eeo.raceOrEthnicity || 'Prefer not to disclose', 'eeo.race', 0.94);
  if (/\b(?:veteran|military(?:\s+service)?)\b/.test(fullHint)) return hit(field.options?.length && !matchOption('No', field.options, field) ? 'I am not a protected veteran' : false, 'eeo.veteran', 0.96);
  if (/\bdisabilit/.test(fullHint)) return hit(eeo.disabilityStatus || 'No', 'eeo.disability', 0.94);
  if (/\b(lgbtq|sexual orientation|transgender)\b/.test(fullHint)) return hit('Prefer not to say', 'eeo.decline', 0.93);
  if (/\b(how did you hear|referral source|where did you learn|how did you find)\b/.test(fullHint)) return hit('LinkedIn', 'candidate.referralSources', 0.94);

  if (!isNarrativeEssayPrompt && /\b(willing to relocate|relocation|commute|on.?site|work from office|hybrid|in.?person)\b/.test(fullHint)) {
    if (ctxLoc.target === 'foreign') return hit(false, 'location.foreignRelocate', 0.91);
    const hasYesNoOnly = (field.options || []).length > 0 && (field.options || []).length <= 3 && (field.options || []).some((o) => /^\s*yes\b/i.test(String(o))) && (field.options || []).some((o) => /^\s*no\b/i.test(String(o)));
    if (!hasYesNoOnly && /\bhybrid|on.?site|remote|work mode|arrangement\b/.test(fullHint) && field.options?.length && (field.options || []).some((o) => /hybrid|remote|on.?site/i.test(String(o)))) {
      return hit('Hybrid', 'professional.workPreference', 0.93);
    }
    return hit(Boolean(facts.allIndianOfficeCities ?? prof.willingToRelocate ?? true), 'confirmedFacts.allIndianOfficeCities', 0.94);
  }
  if (!isNarrativeEssayPrompt && /\b(shift|night shift|rotational|weekend|travel)\b/.test(fullHint)) return hit(true, 'confirmedFacts.shiftFlexibility', 0.93);

  // Rating / proficiency / competency 1-10 or 1-5 numeric scale questions (never match prose supervisor essays!)
  if (/\b(?:rate\s+your|on\s+a\s+scale\s+of|scale\s+of\s+1\s*(?:-|to|–)\s*(?:5|10)|1\s*-\s*10|1\s+to\s+10)\b/i.test(fullHint) && !/\bsupervisor\b/i.test(fullHint)) {
    const isFive = /\b1\s*(?:-|to|–)\s*5\b/i.test(fullHint);
    const strongTech = /\b(python|java|sql|pyspark|spark|kafka|snowflake|liquibase|jenkins|javascript|typescript|react|node\.?js|git|etl|c\+\+)\b/i.test(fullHint);
    const noExpList = (candidate.applicationPreferences?.noExperienceWith || []).map((s) => cleanQuestionText(s)).filter(Boolean);
    const unverifiedTech = /\b(flutter|dart|rust|golang|swift|kotlin|ruby|php|salesforce|selenium|sap)\b/i.test(fullHint) || noExpList.some((x) => x.length >= 3 && fullHint.includes(x));
    const scoreVal = strongTech ? (isFive ? '4' : '8') : (unverifiedTech ? (isFive ? '1' : '2') : (isFive ? '3' : '6'));
    return hit(scoreVal, 'skills.numericScale', 0.94);
  }

  // Skill years or boolean skill-experience question (exclude date/year/education/birth fields)
  if ((/\byears?\b|\bexperience (with|in|using)\b|\bproficiency\b|\bhands.?on\b/.test(fullHint)) && fType !== 'textarea' && !/\b(start|end|graduation|birth|dob|month|calendar|date)\b/.test(fullHint)) {
    const sy = resolveSkillYears(label, candidate);
    if (sy.matched) {
      const optsLower = (field.options || []).map((o) => String(o?.label ?? o ?? '').toLowerCase());
      const looksBoolean = fType === 'checkbox' || (optsLower.length >= 2 && optsLower.includes('yes') && optsLower.includes('no'));
      if (looksBoolean) return hit(Number(sy.years) > 0, `skillBool.${sy.skill}`, 0.92);
      return hit(sy.years, `skillYears.${sy.skill}`, 0.92);
    }
  }

  // 4. Hybrid BM25 + Char-3gram semantic retrieval over qaBank + answers
  // Do not let generic qaBank ("What excites/frustrates you" -> "Manual loops...") hijack company-mission / "why company" essays.
  const isCompanyMissionOrMotivation = /\b(?:mission|why\s+(?:are\s+you\s+(?:interested|excited)|do\s+you\s+want\s+to\s+join)|(?:excited|passionate|drawn)\s+about\s+(?:the\s+)?[a-z0-9\s.'-]{0,40}\b(?:mission|vision|company|team|role)|company'?s?\s+mission)\b/i.test(fullHint);
  const usedQa = context.usedQaAnswers instanceof Set ? context.usedQaAnswers : null;
  const hits = isCompanyMissionOrMotivation ? [] : retrieveQaMatches(field.label || label, { employerKey: context.employerKey, limit: 5 }, candidate);
  for (const h of hits) {
    if (h.score < 0.58 || !passesHybridSafety(label, h.value, fType)) continue;
    const normVal = String(h.value || '').replace(/\s+/g, ' ').trim();
    if (usedQa && normVal.length > 80 && usedQa.has(normVal)) continue;
    if (usedQa && normVal.length > 80) usedQa.add(normVal);
    return coerceResult(h.value, field, `qaMatch(${h.question.slice(0, 40)})`, `hybrid_${h.source}`, h.score, candidate);
  }

  // 5. Grounded paragraph composer for open-ended textareas / engineering prompts
  const para = composeGroundedParagraph(field, context, candidate);
  if (para) {
    return coerceResult(para.text, field, para.rule, 'grounded_paragraph', 0.89, candidate);
  }

  return {
    value: null,
    confidence: hits[0]?.score || 0,
    source: 'unresolved',
    rule: 'none',
    optionMatch: null,
    abstained: true,
    suggestions: hits,
    reason: 'No high-confidence grounded match',
  };
}

/**
 * Deterministically compose a strictly grounded 3-5 sentence engineering paragraph from verified candidate.json facts.
 */
export function composeGroundedParagraph(field, context = {}, candidate = loadCandidate()) {
  const fType = (field.type || field.tag || '').toLowerCase();
  if ((field.options && field.options.length > 0) || ['checkbox', 'radio', 'file', 'date', 'number', 'email', 'tel', 'url'].includes(fType)) {
    return null;
  }
  const rawLabel = normalizeText([field.label, field.ariaLabel, field.placeholder].filter(Boolean).join(' '));
  const q = cleanQuestionText(rawLabel);
  if (!q || q.length < 6) return null;
  if (fType !== 'textarea' && q.split(/\s+/).length <= 5 && !/\b(describe|explain|tell us|elaborate|why|summary|motivation|ambitions)\b/i.test(q)) {
    return null;
  }

  // Never hallucinate PII, short dates/salaries, referrals, or excluded skills
  if (/\b(pan|aadhaar|aadhar|ssn|passport|social security|date of birth|dob|salary|ctc|compensation|expected pay|notice period|referr?er|which city|postal|zip|phone|email)\b/.test(q)) {
    return null;
  }
  if (/^cards\[/i.test(String(field.name || '')) && !field.required && !/\b(describe|explain|why|anything else|summary|project|tell us)\b/i.test(rawLabel)) {
    return null;
  }
  const noExp = (candidate.applicationPreferences?.noExperienceWith || []).map((s) => cleanQuestionText(s));
  for (const forbidden of noExp) {
    if (forbidden && forbidden.length >= 3 && q.includes(forbidden) && !/\bmorgan stanley|python|java|spark|kafka|snowflake|sql\b/.test(q)) {
      return {
        text: `I have not used ${forbidden} directly in production; my hands-on engineering experience centers on Python ETL, PySpark, Kafka, Azure Snowflake, Jenkins CI/CD, and Java REST APIs from my Morgan Stanley apprenticeship.`,
        rule: 'para.honest_no_domain',
      };
    }
  }

  const isEssay = fType === 'textarea' || /\b(describe|explain|tell us|elaborate|why do you|why should we|why are you interested|what is the most|hardest|complex|project|diagnose|approach|how would you|which.*tools|in \d+-\d+ sentences|anything else|additional information|summary|cover letter|motivation|recent work|ambitions|looking forward)\b/i.test(rawLabel);
  if (!isEssay) return null;

  // Guard against pasting engineering bios into pure creative/branding/non-tech prompts
  if (/\b(branding|brand identity|packaging design|artworker|illustration|typography|fashion design|photography|copywriting)\b/i.test(q) &&
      !/\b(software|data|python|java|ai|ml|engineering|backend|cloud|platform|code|analytics|technical)\b/i.test(q)) {
    return null;
  }

  const company = context.company || candidate.company || '';
  const usedRules = context.usedParaRules instanceof Set ? context.usedParaRules : null;
  const pickUnused = (cands) => {
    for (const c of cands) {
      if (!usedRules || !usedRules.has(c.rule)) {
        usedRules?.add(c.rule);
        return c;
      }
    }
    if (usedRules) {
      const pool = [
        FACETS.production_deployment,
        FACETS.data_backend_liquibase,
        FACETS.evaluation_and_guardrails,
        FACETS.agent_orchestration,
        FACETS.performance_profiling,
        FACETS.achievements,
        FACETS.rag_and_retrieval,
        FACETS.ai_and_python_systems,
        FACETS.general_bio,
      ];
      for (const c of pool) {
        if (!usedRules.has(c.rule)) {
          usedRules.add(c.rule);
          return c;
        }
      }
    }
    return cands[0];
  };
  const toolsListPrompt = /\b(which|what)\b.*\b(tools|profil(?:er|ing)\s+tools)\b/i.test(q);
  const testingTypesPrompt = /\btypes?\s+of\s+performance\s+test|\bload\s+test(?:ing)?\b/i.test(q);
  const perfPrompt = /\b(performance|slow under load|latency|throughput|bottleneck|profil\w*|scal\w*|optimi[sz]\w*|timeout|memory)\b/i.test(q);
  const evalPrompt = /\b(eval\w*|hallucinat\w*|benchmark|accuracy|rubric|guardrail|red.?team|grounding|factual|verif\w*|reliab\w*)\b/i.test(q);
  const agentPrompt = /\b(agent\w*|mcp|tool.?use|orchestrat\w*|multi.?step|workflow|state machine)\b/i.test(q);
  const ragPrompt = /\b(rag|retriev\w*|embed\w*|vector|chunk\w*|bm25|rerank|semantic search)\b/i.test(q);
  const deployPrompt = /\b(deploy\w*|production|ship\w*|monitor\w*|observab\w*|incident|debug\w*|rollout|postmortem)\b/i.test(q);
  const aiPrompt = /\b(\bai\b|llm|agent|machine learning|ml\b|automation|hardest.*problem|complex.*python|built|architecture)\b/i.test(q);
  const dataPrompt = /\b(sql|database|schema|etl|spark|pyspark|kafka|snowflake|data pipeline|grant|liquibase|ci\/cd|jenkins)\b/i.test(q);
  const learningPrompt = /\b(looking forward to learn|aiming to learn|hope to learn|want to learn|gain from this)\b/i.test(q);
  const achievementPrompt = /\b(achievement|accomplishment|proud of|open.?source|recent project)\b/i.test(q);
  const motivationPrompt = /\b(why .*(?:interested|excited|want to join|company|us)|excited\s+about|mission|ambitions|motivation|caught your attention)\b/i.test(q);

  const FACETS = {
    profiling_tools: {
      text: 'Splunk and Grafana for observability/latency telemetry, Python throughput & concurrency benchmarking harnesses (used to tune a 140-worker Python ETL pipeline to 3.9x throughput at Morgan Stanley), plus SQL/Snowflake query profiling and Jenkins CI metrics.',
      rule: 'para.profiling_tools',
    },
    performance_testing_types: {
      text: 'I have run concurrency, throughput, and scalability load testing on data pipelines. During my Morgan Stanley apprenticeship, I stress-tested a Python ETL pipeline up to 140 concurrent workers, identified worker thrashing past optimal concurrency, and tuned parallelism and batching to achieve a 3.9x throughput speedup over baseline.',
      rule: 'para.performance_testing_types',
    },
    performance_profiling: {
      text: 'When an application slows under load, I start with latency/throughput telemetry in Splunk and Grafana to isolate whether the bottleneck is database/Snowflake query plans, Kafka consumer lag, connection pools, or thread contention. Rather than blindly adding workers—like the 140-worker ETL bottleneck I fixed at Morgan Stanley for a 3.9x speedup—I measure resource saturation first and tune batch sizes, indexes, or concurrency.',
      rule: 'para.performance_profiling',
    },
    evaluation_and_guardrails: {
      text: 'I approach AI and automation evaluation using strict fail-closed verification rather than trusting raw single-pass outputs. In my deterministic form/LLM pipeline, every predicted field goes through regex safety checks, explicit option-aliasing validation, DOM/React state readback, and adversarial regression tests so ungrounded or low-confidence predictions abstain cleanly instead of leaking bad values.',
      rule: 'para.evaluation_and_guardrails',
    },
    agent_orchestration: {
      text: 'I built a bounded browser-automation and tool-orchestration pipeline in TypeScript and Node.js that drives multi-step Chrome DevTools Protocol workflows deterministically. Instead of open-ended unconstrained loops, each stage enforces explicit readiness polling, per-step retry budgets, iframe/shadow-DOM targeting, and HTTP POST confirmation gates before recording state transitions.',
      rule: 'para.agent_orchestration',
    },
    rag_and_retrieval: {
      text: 'For field-to-answer retrieval, I combined deterministic rule matching with hybrid BM25 lexical scoring, character 3-gram similarity, and bge-m3 embedding cosine fallback gated by safety constraints. That layered design keeps exact facts fast and auditable while isolating ambiguous paraphrases through schema and threshold guards.',
      rule: 'para.rag_and_retrieval',
    },
    production_deployment: {
      text: 'In production at Morgan Stanley (2025-08 to 2026-08), I shipped Big Data CIAM workflows and Java/Python services through Jenkins CI/CD with auditable rollouts and Splunk/Grafana observability. For database changes, I converted manual entitlements into versioned Liquibase changesets covering 135 role-based grants across 7+ schemas so releases are repeatable and reviewable.',
      rule: 'para.production_deployment',
    },
    ai_and_python_systems: {
      text: 'My most complex Python and TypeScript/Node.js systems work involves building a deterministic browser-automation and LLM-evaluation workflow engine, alongside production Python ETL pipelines at Morgan Stanley. Rather than trusting unverified single-pass outputs, I combined DOM/React state verification, retry bounds, structured extraction, and regression self-tests so workflows fail closed safely. At Morgan Stanley, I also built Big Data CIAM workflows using Spark, Kafka, PySpark, Azure Snowflake, and Jenkins CI/CD.',
      rule: 'para.ai_and_python_systems',
    },
    data_backend_liquibase: {
      text: 'As a Technology Apprentice at Morgan Stanley (2025-08 to 2026-08), I developed Python ETL pipelines, maintained Java REST APIs, and built Big Data CIAM workflows on Spark, Kafka, PySpark, Azure Snowflake, and Jenkins CI/CD. I also migrated manual database entitlements into deterministic Liquibase change sets covering 135 role-based grants across more than seven schemas so deployments are auditable by diff and repeatable in CI.',
      rule: 'para.data_backend_liquibase',
    },
    learning_goals: {
      text: `I am eager to deepen my production systems experience at ${company || 'your engineering team'} by owning reliable backend services, data pipelines, and automated quality gates alongside senior engineers. Building on my 1-year Technology Apprenticeship at Morgan Stanley (Python ETL, Spark, Kafka, Azure Snowflake, Java REST APIs), I want to sharpen my architectural judgment in scalability, observability, and collaborative code review.`,
      rule: 'para.learning_goals',
    },
    achievements: {
      text: 'One milestone I am especially proud of is optimizing a 140-worker Python ETL pipeline at Morgan Stanley to achieve a 3.9x throughput speedup after diagnosing concurrency thrashing, alongside automating 135 schema grants through versioned Liquibase migrations. Beyond work, I have solved 2,700+ algorithmic problems and merged a pull request into MediaWiki.',
      rule: 'para.achievements',
    },
    motivation_company: {
      text: `My goal is to grow as a software and data engineer who bridges strong computer science fundamentals with dependable production execution. Having completed a year-long Technology Apprenticeship at Morgan Stanley (2025-08 to 2026-08) across Python, Java, Spark, and Snowflake systems, ${company || 'this role'} stands out as an environment where I can contribute immediately (0-day notice) and keep raising engineering rigor.`,
      rule: 'para.motivation_company',
    },
    cover_note: {
      text: `I am applying for ${context.title || 'this engineering role'}${company ? ` at ${company}` : ''}. During my 1-year Technology Apprenticeship at Morgan Stanley (Aug 2025 – Aug 2026), I streamed 5M+ events across PySpark, Kafka, and Azure Snowflake at 0% discrepancy, automated 135 role-based schema grants via Liquibase and Jenkins CI/CD, improved Python ETL throughput 3.9x, and maintained Java Spring Boot REST APIs for 500K+ users. Backed by a 9.35/10 B.E. CSE CGPA (Chitkara University, 2026), 2,700+ solved DSA problems, and a merged MediaWiki PR, I am available immediately (0-day notice).`,
      rule: 'para.cover_note',
    },
    general_bio: {
      text: `I am a 2026 B.E. Computer Science and Engineering graduate (Chitkara University, 9.35 CGPA) with a completed 1-year Technology Apprenticeship at Morgan Stanley (2025-08 to 2026-08), where I built Big Data CIAM workflows and Python ETL pipelines using Spark, Kafka, PySpark, Azure Snowflake, Jenkins CI/CD, and Java REST APIs${company ? `, and I am excited to bring this backend and data engineering rigor to ${company}` : ''}. I also bring strong fundamentals (2,700+ algorithm problems solved and a merged pull request to MediaWiki) and am available immediately (0-day notice) in Bengaluru or hybrid/remote roles across India.`,
      rule: 'para.general_bio',
    },
  };

  if (/\bcover\s*letter\b/i.test(q)) return field.required ? FACETS.cover_note : null;

  if (toolsListPrompt) return pickUnused([FACETS.profiling_tools, FACETS.performance_profiling]);
  if (testingTypesPrompt) return pickUnused([FACETS.performance_testing_types, FACETS.evaluation_and_guardrails]);
  if (perfPrompt) return pickUnused([FACETS.performance_profiling, FACETS.performance_testing_types, FACETS.production_deployment]);
  if (ragPrompt) return pickUnused([FACETS.rag_and_retrieval, FACETS.evaluation_and_guardrails, FACETS.ai_and_python_systems]);
  if (evalPrompt) return pickUnused([FACETS.evaluation_and_guardrails, FACETS.agent_orchestration, FACETS.production_deployment]);
  if (agentPrompt) return pickUnused([FACETS.agent_orchestration, FACETS.evaluation_and_guardrails, FACETS.ai_and_python_systems]);
  if (deployPrompt && aiPrompt) return pickUnused([FACETS.ai_and_python_systems, FACETS.production_deployment, FACETS.agent_orchestration]);
  if (deployPrompt) return pickUnused([FACETS.production_deployment, FACETS.data_backend_liquibase, FACETS.achievements]);
  if (aiPrompt) return pickUnused([FACETS.ai_and_python_systems, FACETS.agent_orchestration, FACETS.evaluation_and_guardrails, FACETS.rag_and_retrieval, FACETS.production_deployment]);
  if (dataPrompt) return pickUnused([FACETS.data_backend_liquibase, FACETS.production_deployment, FACETS.achievements]);
  if (learningPrompt) return pickUnused([FACETS.learning_goals, FACETS.motivation_company]);
  if (achievementPrompt) return pickUnused([FACETS.achievements, FACETS.data_backend_liquibase]);
  if (motivationPrompt) return pickUnused([FACETS.motivation_company, FACETS.learning_goals, FACETS.general_bio]);
  return pickUnused([FACETS.general_bio, FACETS.achievements, FACETS.data_backend_liquibase, FACETS.production_deployment, FACETS.ai_and_python_systems, FACETS.evaluation_and_guardrails, FACETS.agent_orchestration]);
}

function resolveIntentDeterministically(intent, field, context = {}, candidate = loadCandidate()) {
  const prof = candidate.professional || {};
  const facts = candidate.confirmedFacts || {};
  const eeo = candidate.eeo || {};
  const edu = (candidate.education && candidate.education[0]) || {};
  const rawLabel = normalizeText([field.label, field.ariaLabel, field.placeholder].filter(Boolean).join(' '));
  const fType = (field.type || field.tag || '').toLowerCase();
  const ctxLoc = resolveCountryTarget(rawLabel, context);
  const pick = (v, r, conf) => coerceResult(v, field, `semIntent(${r})`, 'semantic_intent', conf, candidate);

  switch (intent) {
    case 'notice_period':
      if (fType === 'number' || /\bdays\b/i.test(rawLabel)) return pick('0', intent, 0.92);
      if (field.options?.length || fType === 'radio') return pick('Immediate', intent, 0.92);
      return pick('Immediate (0 days notice period; available right away)', intent, 0.92);
    case 'currently_serving_notice':
      return pick(false, intent, 0.92);
    case 'former_employee':
      return pick(false, intent, 0.92);
    case 'conflict_of_interest':
      return pick(false, intent, 0.92);
    case 'privacy_consent':
    case 'followup_sms_consent':
    case 'background_check_consent':
    case 'assessment_willingness':
      return pick(true, intent, 0.92);
    case 'full_or_part_time':
      return pick('Full-time', intent, 0.92);
    case 'education_degree_level': {
      if (field.options?.length) {
        const d = ['Bachelor of Engineering', "Bachelor's Degree", 'Bachelor', 'Undergraduate', 'B.E.', 'B.Tech'].find((c) => matchOption(c, field.options, field));
        if (d) return pick(d, intent, 0.91);
      }
      return pick(edu.degree || 'Bachelor of Engineering', intent, 0.91);
    }
    case 'education_major':
      return pick(edu.fieldOfStudy || 'Computer Science and Engineering', intent, 0.91);
    case 'work_auth_india':
      return pick(ctxLoc.target === 'india', intent, 0.91);
    case 'visa_sponsorship_foreign':
      return pick(ctxLoc.target === 'foreign', intent, 0.91);
    case 'relocation_india':
      return pick(ctxLoc.target !== 'foreign', intent, 0.90);
    case 'work_arrangement_mode':
      return pick(field.options?.length ? 'Hybrid' : (prof.workPreference || 'Hybrid'), intent, 0.90);
    case 'expected_salary':
    case 'current_salary':
      return pick(formatSalaryValue(cleanQuestionText(rawLabel), fType, facts, prof), intent, 0.90);
    case 'current_company':
      return pick(prof.currentCompany || 'Unemployed', intent, 0.90);
    case 'referral_source':
      return pick('LinkedIn', intent, 0.91);
    case 'publications_honest':
      if (field.options?.length || fType === 'radio' || fType === 'checkbox') return pick(false, intent, 0.91);
      return pick('No published peer-reviewed research papers or patents yet. My public engineering work includes a merged MediaWiki core pull request (Wikimedia Road to Wiki Cohort 1) and shipped open-source projects at https://shivammahajan.com/projects/.', intent, 0.90);
    case 'conditional_please_specify':
      return pick('N/A', intent, 0.90);
    case 'ai_tools_experience': {
      if (field.options?.length) {
        const aiPick = ['Production', 'Built', 'Intermediate', 'Hands-on', 'Regular', 'Daily', 'Yes'].find((c) => matchOption(c, field.options, field));
        if (aiPick) return pick(aiPick, intent, 0.90);
      }
      return pick('Hands-on Python/AI experience building RAG/LLM evaluation workflows and agent pipelines.', intent, 0.90);
    }
    case 'observability_experience': {
      if (field.options?.length) {
        const obsPick = ['Hands-on', 'Production', 'Grafana', 'Splunk', 'Intermediate', 'Yes'].find((c) => matchOption(c, field.options, field));
        if (obsPick) return pick(obsPick, intent, 0.90);
      }
      return pick('Hands-on production observability, monitoring, and log analysis with Grafana and Splunk from my Morgan Stanley apprenticeship.', intent, 0.90);
    }
    case 'disciplinary_resignation_no':
      return pick(false, intent, 0.93);
    case 'prior_job_responsibilities':
      return pick(candidate.experience?.[0]?.description || 'Built Big Data CIAM workflows using Spark, Kafka, PySpark, Azure Snowflake and Jenkins CI/CD. Developed Python ETL pipelines and maintained Java REST APIs.', intent, 0.91);
    case 'reason_leaving_role':
      return pick('Completed fixed-term 1-year Technology Apprenticeship at Morgan Stanley (2025-08 to 2026-08) and graduated B.E. CSE (2026); seeking full-time engineering roles.', intent, 0.91);
    case 'recent_job_title':
      return pick(candidate.experience?.[0]?.title || 'Technology Apprentice', intent, 0.92);
    case 'nda_confidentiality_agree':
      if (field.options?.length) {
        const ack = ['I Acknowledge and Agree', 'Confirmed', 'I agree', 'Yes', 'Agree'].find((c) => matchOption(c, field.options, field));
        if (ack) return pick(ack, intent, 0.92);
      }
      return pick(true, intent, 0.92);
    case 'itar_export_control_no':
    case 'government_clearance_none':
      if (field.options?.length) {
        const noOpt = ['None', 'No', 'Not a US Citizen', 'N/A'].find((c) => matchOption(c, field.options, field));
        if (noOpt) return pick(noOpt, intent, 0.92);
      }
      return pick(false, intent, 0.92);
    case 'other_language_none':
      if (field.options?.length) {
        const z = ['None', 'Zero', 'Cero', 'No'].find((c) => matchOption(c, field.options, field));
        if (z) return pick(z, intent, 0.91);
      }
      return pick(false, intent, 0.91);
    case 'english_hindi_proficient':
      if (field.options?.length) {
        const fl = ['Fluent', 'Advanced', 'C1', 'Full professional proficiency', 'Proficient'].find((c) => matchOption(c, field.options, field));
        if (fl) return pick(fl, intent, 0.91);
      }
      return pick('Fluent (English, Hindi)', intent, 0.91);
    case 'prior_org_industry':
      if (field.options?.length) {
        const ind = ['Financial Services', 'FinTech', 'Information Technology', 'Technology'].find((c) => matchOption(c, field.options, field));
        if (ind) return pick(ind, intent, 0.90);
      }
      return pick('Financial Services / Information Technology', intent, 0.90);
    case 'prior_org_size':
      if (field.options?.length) {
        const sz = ['10,000+', '5,000+', '1,000+'].find((c) => matchOption(c, field.options, field));
        if (sz) return pick(sz, intent, 0.90);
      }
      return pick('10,000+', intent, 0.90);
    case 'individual_contributor_capacity':
      if (field.options?.length) {
        const ic = ['Individual contributor', 'Individual Contributor'].find((c) => matchOption(c, field.options, field));
        if (ic) return pick(ic, intent, 0.91);
      }
      return pick('Individual contributor', intent, 0.91);
    case 'salary_period_annual':
      return pick('Annual', intent, 0.91);
    case 'communication_preference_email':
      return pick('Email', intent, 0.91);
    case 'team_area_engineering':
      if (field.options?.length) {
        const tm = ['Software Engineering', 'Engineering', 'Backend', 'Data Engineering', 'Data Science / Analytics'].find((c) => matchOption(c, field.options, field));
        if (tm) return pick(tm, intent, 0.90);
      }
      return pick('Software Engineering', intent, 0.90);
    case 'available_start_date_immediate':
      if (fType === 'date') return pick(new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10), intent, 0.92);
      return pick('Immediate', intent, 0.92);
    case 'non_us_state_not_in_us':
      if (field.options?.length) {
        const ns = ['Not in the US', 'Outside US/Canada', 'Not Applicable', 'Karnataka'].find((c) => matchOption(c, field.options, field));
        if (ns) return pick(ns, intent, 0.92);
      }
      return pick('Karnataka', intent, 0.91);
    default:
      return null;
  }
}

/**
 * Optional SQLite-cached 256-dim embedding fallback over qaBank (reusing vec_cache so no repeated API churn).
 */
export async function resolveWithEmbeddings(unresolvedFields, context = {}, candidate = loadCandidate(), opts = {}) {
  if (!unresolvedFields?.length) return [];
  const { docs } = ensureRetrievalIndex(candidate);
  const topDocs = docs.filter((d) => d.source === 'qaBank' && String(d.value).length < 220 && !isVagueGenericLabel(d.question)).slice(0, 80);
  if (!topDocs.length) return [];

  const qLabels = unresolvedFields.map((f) => f.label || f.ariaLabel || f.placeholder || '');
  const dLabels = topDocs.map((d) => d.question);
  const allVecs = await embedTextsCached([...qLabels, ...dLabels], { dbPath: opts.cacheDbPath, offlineOnly: Boolean(opts.offlineOnly) }).catch(() => []);
  if (!allVecs.length || allVecs.some((v, idx) => idx >= qLabels.length && !v)) return [];

  const qCount = unresolvedFields.length;
  return unresolvedFields.map((f, qi) => {
    const qLabel = qLabels[qi];
    const qv = allVecs[qi];
    if (!qv || isVagueGenericLabel(qLabel)) {
      return { value: null, confidence: 0, source: 'vec256_qa', abstained: true };
    }
    let bestDoc = null;
    let bestSim = -1;
    for (let di = 0; di < topDocs.length; di++) {
      const sim = dotCosine(qv, allVecs[qCount + di]);
      if (sim > bestSim) { bestSim = sim; bestDoc = topDocs[di]; }
    }
    if (bestDoc && bestSim >= 0.84 && passesHybridSafety(qLabel, bestDoc.value, (f.type || f.tag || '').toLowerCase())) {
      return coerceResult(bestDoc.value, f, `vec256(${bestDoc.question.slice(0, 35)})`, 'vec256_qa', Number(bestSim.toFixed(3)), candidate);
    }
    return { value: null, confidence: Number((bestSim || 0).toFixed(3)), source: 'vec256_qa', abstained: true };
  });
}

export async function resolveBatch(fields, context = {}, { semantic = false, cacheDbPath, providersOverride, dryCacheOnly = false } = {}) {
  const candidate = loadCandidate();
  if (semantic && !dryCacheOnly && !providersOverride && context?.title) {
    await classifyRoleArchetypesBatch([{ title: context.title, description: context.description || '' }], { dbPath: cacheDbPath }).catch(() => []);
  }
  const batchCtx = { ...context, usedParaRules: new Set(), usedQaAnswers: new Set() };
  const results = fields.map((f) => resolveField(f, batchCtx, candidate));
  if (semantic) {
    let unresolvedIdx = [];
    let unresolvedFields = [];
    results.forEach((r, i) => {
      if (r.abstained && (fields[i].type || '').toLowerCase() !== 'file' && (fields[i].label || fields[i].placeholder)) {
        unresolvedIdx.push(i);
        unresolvedFields.push(fields[i]);
      }
    });

    // Fast SQLite-cached 256-dim semantic intent router BEFORE calling expensive LLM!
    if (unresolvedFields.length && !dryCacheOnly && !providersOverride) {
      const qTexts = unresolvedFields.map((f) => f.label || f.ariaLabel || f.placeholder || '');
      const intents = await classifyQuestionIntentsBatch(qTexts, { dbPath: cacheDbPath }).catch(() => []);
      const afterIntentIdx = [];
      const afterIntentFields = [];
      unresolvedIdx.forEach((origIdx, j) => {
        const cls = intents[j];
        if (cls?.intent) {
          const det = resolveIntentDeterministically(cls.intent, fields[origIdx], context, candidate);
          if (det && !det.abstained && passesHybridSafety(fields[origIdx].label || '', det.value, (fields[origIdx].type || '').toLowerCase())) {
            results[origIdx] = det;
            return;
          }
        }
        afterIntentIdx.push(origIdx);
        afterIntentFields.push(fields[origIdx]);
      });
      unresolvedIdx = afterIntentIdx;
      unresolvedFields = afterIntentFields;
    }

    if (unresolvedFields.length) {
      const llmRes = await resolveWithLlmAndCache(unresolvedFields, context, candidate, { cacheDbPath, providersOverride, dryCacheOnly }).catch(() => []);
      const stillIdx = [];
      const stillFields = [];
      unresolvedIdx.forEach((origIdx, j) => {
        const hit = llmRes[j];
        if (hit && !hit.abstained && passesHybridSafety(fields[origIdx].label || '', hit.value, (fields[origIdx].type || '').toLowerCase())) {
          results[origIdx] = coerceResult(hit.value, fields[origIdx], hit.rule, hit.source, hit.confidence, candidate);
        } else {
          stillIdx.push(origIdx);
          stillFields.push(fields[origIdx]);
        }
      });
      if (stillFields.length && !dryCacheOnly && !providersOverride) {
        const semRes = await resolveWithEmbeddings(stillFields, context, candidate, { cacheDbPath });
        semRes.forEach((sr, j) => {
          if (sr && !sr.abstained) results[stillIdx[j]] = sr;
        });
      }
    }
  }
  return results;
}

/**
 * Hard pre-submit quality gate preventing low-quality/corrupt resumes or wrong/slop answers
 * from ever being submitted. Returns { ok, issues }.
 */
export function validatePreSubmitQuality({ filled = [], resumePath = '', requireResume = false, todayIso = new Date().toISOString().slice(0, 10) } = {}) {
  const issues = [];
  if (requireResume || resumePath) {
    if (!resumePath || !fs.existsSync(resumePath)) {
      issues.push('RESUME_MISSING');
    } else {
      try {
        const st = fs.statSync(resumePath);
        if (st.size < 15_000) issues.push(`RESUME_TOO_SMALL:${st.size}`);
        const fd = fs.openSync(resumePath, 'r');
        const head = Buffer.alloc(5);
        fs.readSync(fd, head, 0, 5, 0);
        fs.closeSync(fd);
        if (head.toString('ascii') !== '%PDF-') issues.push('RESUME_NOT_PDF');
      } catch {
        issues.push('RESUME_UNREADABLE');
      }
    }
  }
  const slopRe = /\b(?:as an ai|i don'?t have access|lorem ipsum|\[insert\b|\[your name\]|\[company\s*name\]|todo:)\b|```/i;
  let addrLine1Val = '';
  let addrLine2Val = '';
  for (const it of filled || []) {
    const lbl = String(it?.label || '').replace(/\s+/g, ' ').trim();
    const val = String(it?.actual ?? it?.value ?? '').trim();
    const valLow = val.toLowerCase();
    if (!lbl || !val) continue;
    if (/\baddress\s*line\s*1\b/i.test(lbl)) addrLine1Val = valLow;
    if (/\baddress\s*line\s*2\b/i.test(lbl)) addrLine2Val = valLow;
    if (/^(?:if\s+(?:you\s+)?(?:answered|selected|checked)\s+['"]?yes['"]?|if\s+yes\b)/i.test(lbl) && /^(?:text|textarea)$/i.test(String(it?.type || 'text')) && /^(?:yes|no|true|false)$/i.test(valLow)) {
      issues.push(`BOOL_IN_CONDITIONAL_TEXT:${lbl.slice(0, 35)}`);
    }
    if (/^(?:select\.{0,3}|choose\.{0,3}|please\s+select\b.*|--+|none\s+selected)$/i.test(val)) {
      issues.push(`PLACEHOLDER:${lbl.slice(0, 35)}`);
    }
    if (/\b(?:privacy\s*(?:policy|notice)|background\s*(?:check|screening)|data\s*(?:processing|protection))\b/i.test(lbl) && !/\bsms\b|\bmarketing\b|\bnewsletter\b/i.test(lbl) && /^(?:no|false|i do not(?: agree| consent)?)$/i.test(valLow)) {
      issues.push(`NEG_CONSENT:${lbl.slice(0, 35)}`);
    }
    if (/\b(?:target|desired|preferred|expected|anticipated)\s+(?:start|joining)\s+date\b/i.test(lbl) && /^\d{4}-\d{2}-\d{2}$/.test(val) && val < todayIso) {
      issues.push(`PAST_DATE:${val}`);
    }
    if (/\blegally\s+(?:eligible|authorized)\b.*\b(?:us|u\.s\.|united\s+states|uk|united\s+kingdom|canada|germany|eu|europe|singapore)\b/i.test(lbl) && !/\bindia\b/i.test(lbl) && /^(?:yes|true)$/i.test(valLow)) {
      issues.push(`FALSE_FOREIGN_AUTH:${lbl.slice(0, 35)}`);
    }
    if (/\b(?:require|need)\b.*\bsponsorship\b.*\b(?:us|u\.s\.|united\s+states|uk|united\s+kingdom|canada|germany|eu|europe|singapore)\b/i.test(lbl) && !/\bindia\b/i.test(lbl) && /^(?:no|false)$/i.test(valLow)) {
      issues.push(`FALSE_NO_SPONSORSHIP:${lbl.slice(0, 35)}`);
    }
    if (/\b(?:prefix|salutation)\b/i.test(lbl) && /\bshivam\s+mahajan\b/i.test(val)) {
      issues.push(`NAME_IN_PREFIX:${val.slice(0, 20)}`);
    }
    if (/\b(?:phone|mobile|telephone)\b/i.test(lbl) && /^[A-Z]{5}\d{4}[A-Z]$/i.test(val)) {
      issues.push('PAN_IN_PHONE');
    }
    if (/\blinkedin\b/i.test(lbl) && /^https?:\/\//i.test(val) && !/linkedin\.com/i.test(val)) {
      issues.push('BAD_LINKEDIN_URL');
    }
    if (/\bgithub\b/i.test(lbl) && /^https?:\/\//i.test(val) && !/github\.com/i.test(val)) {
      issues.push('BAD_GITHUB_URL');
    }
    if (/\bbrowser\s+console\b|\bapplication\s+code\s+found\b|\bsecret\s+code\b.*\bfilter\s+out\s+(?:bots|robots)\b/i.test(lbl) && val.length > 40) {
      issues.push(`BOT_TRAP_BIO:${lbl.slice(0, 35)}`);
    }
    if (/\b(?:anything\s+(?:else|more)|additional\s+info(?:rmation)?|tell\s+us\s+about\s+you)\b/i.test(lbl) && /^(?:yes|no|true|false)$/i.test(valLow)) {
      issues.push(`YESNO_IN_ESSAY:${val}`);
    }
    if (val.length > 15 && slopRe.test(val)) {
      issues.push(`LLM_SLOP:${lbl.slice(0, 35)}`);
    }
  }
  if (addrLine1Val && addrLine2Val && addrLine1Val.length >= 12 && addrLine1Val === addrLine2Val) {
    issues.push('ADDR2_DUP_ADDR1');
  }
  return { ok: issues.length === 0, issues };
}

if (process.argv[1] === __filename) {
  const args = process.argv.slice(2);
  const qIdx = args.indexOf('--q');
  const optsIdx = args.indexOf('--opts');
  if (qIdx >= 0 && args[qIdx + 1]) {
    const opts = optsIdx >= 0 ? args[optsIdx + 1].split('|') : [];
    const field = { label: args[qIdx + 1], type: opts.length ? 'select' : 'text', options: opts };
    console.log(JSON.stringify(resolveField(field, { url: args[args.indexOf('--url') + 1] || '' }), null, 2));
  } else {
    console.log('Usage: node scratch/lib/value-finder.mjs --q "<question>" [--opts "Opt1|Opt2"] [--url "<jobUrl>"]');
  }
}
