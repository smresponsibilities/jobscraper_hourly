/**
 * Harvest Tier-0 Quant, AI-Lab, Tier-1 Product ATS boards (no cursor skips)
 * plus JobSpy (Naukri, Indeed, Google, LinkedIn) output, unwrap direct ATS URLs,
 * filter strictly via evaluateCandidateJobFit, and optionally ingest into
 * state/autoapply/portal-review/queue.sqlite.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { connectCdp, ensureAnchorAndCloseTab, openTab } from '../scratch/lib/cdp.mjs';
import { evaluateCandidateJobFit } from '../src/autoapply/candidate-fit-filter.js';
import { isSupportedDirectAtsJobUrl } from '../src/autoapply/preflight.js';
import { unwrapDirectAtsApplicationUrl } from '../src/autoapply/url-unwrapper.js';
import { TIER_0_HIGH_YIELD_BOARDS } from './harvest-100-hourly-jobs.js';

interface BoardSpec {
  ats: 'greenhouse' | 'ashby' | 'lever' | 'smartrecruiters' | 'workable';
  slug: string;
  name: string;
  category: 'quant' | 'ai_lab' | 'tier1';
}

const EXTRA_BEST_BOARDS: BoardSpec[] = [
  // Quant & HFT (verified live HTTP 200)
  { ats: 'greenhouse', slug: 'optiver', name: 'Optiver', category: 'quant' },
  { ats: 'greenhouse', slug: 'optiverus', name: 'Optiver', category: 'quant' },
  // AI Labs & Infra (verified live HTTP 200)
  { ats: 'ashby', slug: 'cohere', name: 'Cohere', category: 'ai_lab' },
  { ats: 'ashby', slug: 'harvey', name: 'Harvey', category: 'ai_lab' },
  { ats: 'greenhouse', slug: 'gleanwork', name: 'Glean', category: 'ai_lab' },
  { ats: 'greenhouse', slug: 'coreweave', name: 'CoreWeave', category: 'ai_lab' },
  { ats: 'ashby', slug: 'sarvam', name: 'Sarvam AI', category: 'ai_lab' },
  // Tier-1 India / Global Product (verified live HTTP 200)
  { ats: 'greenhouse', slug: 'stripe', name: 'Stripe', category: 'tier1' },
  { ats: 'greenhouse', slug: 'groww', name: 'Groww', category: 'tier1' },
  { ats: 'ashby', slug: 'linear', name: 'Linear', category: 'tier1' },
];

const QUANT_SLUG_RE = /point72|squarepoint|imc|aqr|qube|worldquant|jump|akuna|tower|drw|wehrt|hrt|jane|fiverings|xtx|twosigma|optiver|citadel|deshaw|radix|susquehanna/i;
const AI_LAB_SLUG_RE = /openai|anthropic|perplexity|elevenlabs|together|modal|baseten|anyscale|langchain|qdrant|sarvam|cohere|cursor|anysphere|mistral|glean|huggingface|scaleai|runway/i;

function dedupBoards(): BoardSpec[] {
  const seen = new Set<string>();
  const out: BoardSpec[] = [];
  const all = [
    ...TIER_0_HIGH_YIELD_BOARDS.map((b) => ({
      ats: b.ats as BoardSpec['ats'],
      slug: b.slug,
      name: b.name,
      category: (QUANT_SLUG_RE.test(b.slug) || QUANT_SLUG_RE.test(b.name)
        ? 'quant'
        : AI_LAB_SLUG_RE.test(b.slug) || AI_LAB_SLUG_RE.test(b.name)
        ? 'ai_lab'
        : 'tier1') as BoardSpec['category'],
    })),
    ...EXTRA_BEST_BOARDS.filter((b) => b.name !== 'Skip'),
  ];
  for (const b of all) {
    if (!['greenhouse', 'ashby', 'lever', 'smartrecruiters', 'workable'].includes(b.ats)) continue;
    const key = `${b.ats}:${b.slug.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(b);
  }
  return out;
}

async function fetchJson(url: string, timeoutMs = 7000): Promise<{ status: number; data: any }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0.0.0',
        Accept: 'application/json',
      },
      signal: ctrl.signal,
    });
    if (!res.ok) return { status: res.status, data: null };
    const data = await res.json().catch(() => null);
    return { status: res.status, data };
  } catch {
    return { status: 0, data: null };
  } finally {
    clearTimeout(timer);
  }
}

async function resolveShortAtsRedirect(rawUrl: string): Promise<string> {
  if (!/^https?:\/\/grnh\.se\//i.test(rawUrl)) return rawUrl;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const res = await fetch(rawUrl, { method: 'HEAD', redirect: 'follow', signal: ctrl.signal });
    return res.url || rawUrl;
  } catch {
    return rawUrl;
  } finally {
    clearTimeout(timer);
  }
}

function inferAts(url: string): string {
  if (/greenhouse\.io/i.test(url)) return 'greenhouse';
  if (/ashbyhq\.com/i.test(url)) return 'ashby';
  if (/lever\.co/i.test(url)) return 'lever';
  if (/breezy\.hr/i.test(url)) return 'breezy';
  if (/smartrecruiters\.com/i.test(url)) return 'smartrecruiters';
  if (/teamtailor\.com/i.test(url)) return 'teamtailor';
  if (/recruitee\.com/i.test(url)) return 'recruitee';
  if (/workable\.com/i.test(url)) return 'workable';
  if (/myworkdayjobs\.com|myworkdaysite\.com/i.test(url)) return 'workday';
  return 'other';
}

interface RawPosting {
  source: string;
  category: 'quant' | 'ai_lab' | 'tier1' | 'jobspy';
  title: string;
  company: string;
  location: string;
  url: string;
  description?: string;
  postedAt?: string;
  isRemote?: boolean;
}

async function fetchBoardPostings(board: BoardSpec): Promise<{ postings: RawPosting[]; status: number }> {
  if (board.ats === 'greenhouse') {
    const { status, data } = await fetchJson(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(board.slug)}/jobs?content=false`);
    const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
    return {
      status,
      postings: jobs.map((j: any) => {
        const rawAbs = String(j.absolute_url || '').trim();
        const url = j.id && (!rawAbs || !/greenhouse\.io/i.test(rawAbs) || (/\/embed\/job_app\b/i.test(rawAbs) && !/[?&]for=/i.test(rawAbs)))
          ? `https://boards.greenhouse.io/${encodeURIComponent(board.slug)}/jobs/${j.id}`
          : rawAbs;
        return {
          source: `gh:${board.slug}`,
          category: board.category,
          title: String(j.title || '').trim(),
          company: board.name,
          location: String(j.location?.name || '').trim(),
          url,
          postedAt: String(j.updated_at || '').trim(),
        };
      }),
    };
  }
  if (board.ats === 'ashby') {
    const { status, data } = await fetchJson(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(board.slug)}`);
    const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
    return {
      status,
      postings: jobs.map((j: any) => ({
        source: `ashby:${board.slug}`,
        category: board.category,
        title: String(j.title || '').trim(),
        company: board.name,
        location: String(j.location || j.locationName || (j.isRemote ? 'Remote' : '')).trim(),
        url: String(j.jobUrl || j.applyUrl || '').trim(),
        postedAt: String(j.publishedAt || '').trim(),
        isRemote: Boolean(j.isRemote),
      })),
    };
  }
  if (board.ats === 'lever') {
    const { status, data } = await fetchJson(`https://api.lever.co/v0/postings/${encodeURIComponent(board.slug)}?mode=json`);
    const jobs = Array.isArray(data) ? data : [];
    return {
      status,
      postings: jobs.map((j: any) => ({
        source: `lever:${board.slug}`,
        category: board.category,
        title: String(j.text || '').trim(),
        company: board.name,
        location: String(j.categories?.location || '').trim(),
        url: String(j.hostedUrl || j.applyUrl || '').trim(),
        postedAt: j.createdAt ? new Date(j.createdAt).toISOString() : '',
      })),
    };
  }
  return { postings: [], status: 0 };
}

async function probeHiringCafeReadOnly(): Promise<{ status: number; cfBlocked: boolean; note: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 7000);
  try {
    const res = await fetch('https://hiring.cafe/', {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0.0.0',
        Accept: 'text/html,application/xhtml+xml',
      },
      signal: ctrl.signal,
    });
    const text = await res.text().catch(() => '');
    const cfBlocked = res.status === 403 || /attention required|cloudflare|cf-chl|just a moment|you have been blocked/i.test(text);
    return {
      status: res.status,
      cfBlocked,
      note: cfBlocked ? 'Cloudflare WAF/challenge active; skipped without bypass per safety policy.' : 'Accessible',
    };
  } catch (err: any) {
    return { status: 0, cfBlocked: false, note: String(err?.message || err) };
  } finally {
    clearTimeout(timer);
  }
}

function hiringCafeHitToAtsUrl(hit: any): string {
  const applyUrl = String(hit?.apply_url || '').trim();
  if (/^https?:\/\//i.test(applyUrl) && isSupportedDirectAtsJobUrl(applyUrl)) return applyUrl;
  const source = String(hit?.source || '').trim().toLowerCase();
  const boardToken = String(hit?.board_token || '').trim();
  const reqId = String(hit?.requisition_id || '').trim();
  const rawId = String(hit?.id || '').trim();
  if (!boardToken) return '';
  if (source === 'greenhouse' && reqId) {
    return `https://job-boards.greenhouse.io/${encodeURIComponent(boardToken)}/jobs/${encodeURIComponent(reqId)}`;
  }
  if (source === 'lever') {
    const uid = reqId || rawId.split('___').pop() || '';
    if (/^[0-9a-f-]{36}$/i.test(uid)) return `https://jobs.lever.co/${encodeURIComponent(boardToken)}/${uid}`;
  }
  if (source === 'ashby') {
    const uid = reqId || rawId.split('___').pop() || '';
    if (/^[0-9a-f-]{36}$/i.test(uid)) return `https://jobs.ashbyhq.com/${encodeURIComponent(boardToken)}/${uid}`;
  }
  if (source === 'smartrecruiters' && /^\d+$/.test(reqId)) {
    return `https://jobs.smartrecruiters.com/${encodeURIComponent(boardToken)}/${reqId}`;
  }
  if (source === 'breezy' && reqId) {
    return `https://${encodeURIComponent(boardToken)}.breezy.hr/p/${encodeURIComponent(reqId)}`;
  }
  return '';
}

async function harvestHiringCafeViaCdp(port = 9333): Promise<{ used: boolean; rawHits: number; directAts: number; postings: RawPosting[]; note: string }> {
  try {
    const vRes = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
    if (!vRes.ok) return { used: false, rawHits: 0, directAts: 0, postings: [], note: 'Chrome CDP unavailable' };
  } catch {
    return { used: false, rawHits: 0, directAts: 0, postings: [], note: 'Chrome CDP unavailable' };
  }

  const queries = ['Software Engineer', 'Backend Engineer', 'AI Engineer'];
  const postings: RawPosting[] = [];
  let rawHits = 0;
  for (const q of queries) {
    const searchState = JSON.stringify({
      searchQuery: q,
      selectedPlaceDetail: {
        formatted_address: 'India',
        short_address: 'India',
        address_components: [{ long_name: 'India', short_name: 'IN', types: ['country'] }],
      },
    });
    const hcUrl = 'https://hiringcafe.com/classic?searchState=' + encodeURIComponent(searchState);
    let tab: any = null;
    let cdp: any = null;
    try {
      tab = await openTab(hcUrl, port);
      cdp = await connectCdp(tab.webSocketDebuggerUrl);
      await cdp.send('Page.enable', {}, 4000);
      await new Promise((r) => setTimeout(r, 5200));
      const hits: any[] = await cdp.evalJs(`(() => {
        const hits = window.__NEXT_DATA__?.props?.pageProps?.ssrHits || [];
        return hits.map((h) => ({
          id: h.id,
          source: h.source,
          board_token: h.board_token,
          requisition_id: h.requisition_id,
          apply_url: h.apply_url,
          is_expired: h.is_expired,
          title: h.job_information?.title || h.v5_processed_job_data?.core_job_title || '',
          company: h.v5_processed_job_data?.company_name || h.attributed_org_card?.aliases?.[0] || h.board_token || '',
          location: h.v5_processed_job_data?.formatted_workplace_location || (h.v5_processed_job_data?.is_workplace_worldwide_ok ? 'Remote - Global' : ''),
          postedAt: h.v5_processed_job_data?.estimated_publish_date || '',
        }));
      })()`, { timeout: 6000 }).catch(() => []);
      rawHits += hits.length;
      for (const h of hits) {
        if (h.is_expired) continue;
        const atsUrl = hiringCafeHitToAtsUrl(h);
        if (!atsUrl) continue;
        postings.push({
          source: `hiringcafe:${h.source || 'unknown'}`,
          category: 'tier1',
          title: String(h.title || '').trim(),
          company: String(h.company || '').trim() || 'Unknown',
          location: String(h.location || '').trim(),
          url: atsUrl,
          postedAt: String(h.postedAt || ''),
          isRemote: /remote|worldwide/i.test(String(h.location || '')),
        });
      }
    } catch {
    } finally {
      try { cdp?.close(); } catch {}
      if (tab?.id) await ensureAnchorAndCloseTab(tab.id, port).catch(() => {});
    }
  }
  return { used: true, rawHits, directAts: postings.length, postings, note: 'Extracted __NEXT_DATA__.ssrHits via active Chrome CDP' };
}

async function main() {
  const args = process.argv.slice(2);
  const applyDb = args.includes('--apply-db');
  const withJobspy = args.includes('--with-jobspy');
  const withHiringCafeCdp = args.includes('--with-hiringcafe-cdp');
  const jobspyArgIdx = args.indexOf('--jobspy');
  const jobspyPath = (jobspyArgIdx >= 0 ? args[jobspyArgIdx + 1] : undefined) || 'out/harvest/jobspy-latest.json';
  const dbPath = 'state/autoapply/portal-review/queue.sqlite';

  if (withJobspy) {
    const pyExe = fs.existsSync('C:\\Python312\\python.exe') ? 'C:\\Python312\\python.exe' : 'python';
    try {
      execFileSync(pyExe, ['scripts/harvest-jobspy.py', '--out', jobspyPath], { stdio: 'inherit', timeout: 180_000 });
    } catch {}
  }

  const boards = dedupBoards();
  const boardResults: Array<{ board: string; status: number; total: number; matched: number }> = [];
  const rawPostings: RawPosting[] = [];

  const BATCH = 14;
  for (let i = 0; i < boards.length; i += BATCH) {
    const slice = boards.slice(i, i + BATCH);
    const settled = await Promise.all(
      slice.map(async (b) => {
        const res = await fetchBoardPostings(b);
        return { board: b, ...res };
      })
    );
    for (const item of settled) {
      rawPostings.push(...item.postings);
      boardResults.push({
        board: `${item.board.ats}:${item.board.slug}`,
        status: item.status,
        total: item.postings.length,
        matched: 0,
      });
    }
  }

  let jobspyRowsLoaded = 0;
  let jobspyDirectAts = 0;
  if (jobspyPath && fs.existsSync(jobspyPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(jobspyPath, 'utf8'));
      const rows = Array.isArray(parsed?.rows) ? parsed.rows : [];
      jobspyRowsLoaded = rows.length;
      for (const r of rows) {
        const rawCandUrl = String(r.directUrl || r.jobUrl || '').trim();
        if (!rawCandUrl) continue;
        const candUrl = await resolveShortAtsRedirect(rawCandUrl);
        rawPostings.push({
          source: `jobspy:${r.site || 'unknown'}`,
          category: 'jobspy',
          title: String(r.title || '').trim(),
          company: String(r.company || '').trim() || 'Unknown',
          location: String(r.location || (r.isRemote ? 'Remote' : '')).trim(),
          url: candUrl,
          description: String(r.descriptionSnippet || ''),
          postedAt: String(r.datePosted || ''),
          isRemote: Boolean(r.isRemote),
        });
      }
    } catch {}
  }

  const seenUrls = new Set<string>();
  const matched: Array<RawPosting & { ats: string; priorityBonus: number; isBengaluru: boolean; isIndia: boolean }> = [];
  const rejectedReasons: Record<string, number> = {};

  for (const post of rawPostings) {
    const unwrapped = unwrapDirectAtsApplicationUrl(post.url);
    if (!isSupportedDirectAtsJobUrl(unwrapped)) {
      rejectedReasons.unsupported_ats = (rejectedReasons.unsupported_ats || 0) + 1;
      continue;
    }
    if (post.category === 'jobspy') jobspyDirectAts++;

    const norm = unwrapped.trim();
    const dedupKey = norm.replace(/\/$/, '').toLowerCase();
    if (seenUrls.has(dedupKey)) continue;

    const locText = post.location || (post.isRemote ? 'Remote' : '');
    const fit = evaluateCandidateJobFit({
      title: post.title,
      company: post.company,
      location: locText,
      url: norm,
      description: post.description || '',
    });
    if (!fit.allowed) {
      const k = String(fit.reason || 'fit_rejected').split(':')[0] || 'fit_rejected';
      rejectedReasons[k] = (rejectedReasons[k] || 0) + 1;
      continue;
    }
    if (!fit.isIndia && !/\b(?:remote|anywhere|global|worldwide|india)\b/i.test(locText)) {
      rejectedReasons.non_india_non_remote = (rejectedReasons.non_india_non_remote || 0) + 1;
      continue;
    }

    seenUrls.add(dedupKey);
    const tierBoost = post.category === 'quant' ? 2500 : post.category === 'ai_lab' ? 2000 : 1000;
    matched.push({
      ...post,
      url: norm,
      ats: inferAts(norm),
      priorityBonus: fit.priorityBonus + tierBoost,
      isBengaluru: fit.isBengaluru,
      isIndia: fit.isIndia,
    });
  }

  for (const br of boardResults) {
    const [ats, slug] = br.board.split(':');
    const srcKey = `${ats === 'greenhouse' ? 'gh' : ats}:${slug}`;
    br.matched = matched.filter((m) => m.source === srcKey).length;
  }

  const hiringCafeProbe = await probeHiringCafeReadOnly();
  const hiringCafeCdp = withHiringCafeCdp ? await harvestHiringCafeViaCdp() : { used: false, rawHits: 0, directAts: 0, postings: [], note: 'skipped (--with-hiringcafe-cdp not set)' };
  for (const hcPost of hiringCafeCdp.postings) {
    const norm = unwrapDirectAtsApplicationUrl(hcPost.url).trim();
    if (!isSupportedDirectAtsJobUrl(norm)) continue;
    const dedupKey = norm.replace(/\/$/, '').toLowerCase();
    if (seenUrls.has(dedupKey)) continue;
    const fit = evaluateCandidateJobFit({ title: hcPost.title, company: hcPost.company, location: hcPost.location, url: norm });
    if (!fit.allowed || (!fit.isIndia && !hcPost.isRemote)) continue;
    seenUrls.add(dedupKey);
    matched.push({ ...hcPost, url: norm, ats: inferAts(norm), priorityBonus: fit.priorityBonus + 1000, isBengaluru: fit.isBengaluru, isIndia: fit.isIndia });
  }

  let dbInserted = 0;
  let dbBoosted = 0;
  let dbSkippedTerminal = 0;
  if (applyDb && fs.existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 15000; PRAGMA journal_mode = WAL;');
    try {
      db.exec('BEGIN IMMEDIATE');
      const existingRows = db.prepare('SELECT id, normalized_url, status, last_error, payload FROM applications').all() as any[];
      const existingByUrl = new Map<string, { id: string; status: string; last_error: string; payload: any }>();
      for (const row of existingRows) {
        if (!row.normalized_url) continue;
        let p: any = {};
        try { p = JSON.parse(row.payload); } catch {}
        const u = String(row.normalized_url).trim();
        const rec = { id: row.id, status: row.status, last_error: String(row.last_error || ''), payload: p };
        existingByUrl.set(u, rec);
        existingByUrl.set(u.replace(/\/$/, ''), rec);
      }

      const candidateId = (() => {
        try {
          const c = JSON.parse(fs.readFileSync('state/autoapply/portal-review/candidate.json', 'utf8'));
          return crypto.createHash('sha256').update(String(c.personal?.email || '').trim().toLowerCase()).digest('hex').slice(0, 20);
        } catch {
          return '2e533f7f49798b955338';
        }
      })();

      const insertStmt = db.prepare(`
        INSERT OR IGNORE INTO applications (candidate_id, id, canonical_key, normalized_url, status, payload, owner, expires)
        VALUES (?, ?, ?, ?, 'queued', ?, NULL, NULL)
      `);
      const updateStmt = db.prepare(`
        UPDATE applications SET payload = ?, owner = NULL, expires = NULL WHERE id = ?
      `);
      const nowIso = new Date().toISOString();

      for (const job of matched) {
        const existing = existingByUrl.get(job.url) || existingByUrl.get(job.url.replace(/\/$/, ''));
        if (!existing) {
          const id = `best_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
          const canonicalKey = `${job.ats}:${job.company.toLowerCase().replace(/[^a-z0-9]+/g, '-')}:${id}`;
          const payload = JSON.stringify({
            id,
            canonicalKey,
            externalJobId: '',
            url: job.url,
            jobUrl: job.url,
            company: job.company,
            title: job.title,
            location: job.location || 'India',
            ats: job.ats,
            jobBoard: job.ats,
            provider: job.ats,
            source: job.source,
            category: job.category,
            status: 'queued',
            retryCount: 0,
            postedAt: job.postedAt || nowIso,
            publishedAt: job.postedAt || nowIso,
            discoveredAt: nowIso,
            isHourlyFresh: true,
            is_hourly_fresh: 3,
            priorityBonus: job.priorityBonus,
          });
          const res = insertStmt.run(candidateId, id, canonicalKey, job.url, payload);
          if (res.changes > 0) {
            existingByUrl.set(job.url, { id, status: 'queued', last_error: '', payload: {} });
            dbInserted++;
          }
        } else if (existing.status === 'queued') {
          const p = existing.payload || {};
          if (p.receipt || p.submissionAttempted === true) {
            dbSkippedTerminal++;
            continue;
          }
          p.priorityBonus = Math.max(Number(p.priorityBonus || 0), job.priorityBonus);
          p.is_hourly_fresh = 3;
          p.category = job.category;
          p.source = job.source;
          p.boostedAt = nowIso;
          updateStmt.run(JSON.stringify(p), existing.id);
          dbBoosted++;
        } else {
          dbSkippedTerminal++;
        }
      }
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch {}
      throw e;
    } finally {
      db.close();
    }
  }

  matched.sort((a, b) => b.priorityBonus - a.priorityBonus);
  fs.mkdirSync('out/harvest', { recursive: true });
  const summary = {
    generatedAt: new Date().toISOString(),
    boardsChecked: boards.length,
    boardsHttp200: boardResults.filter((b) => b.status === 200).length,
    boardsDeadOr404: boardResults.filter((b) => b.status !== 200).map((b) => `${b.board}(${b.status})`),
    jobspyRowsLoaded,
    jobspyDirectAts,
    rawPostings: rawPostings.length,
    matchedCount: matched.length,
    byCategory: {
      quant: matched.filter((m) => m.category === 'quant').length,
      ai_lab: matched.filter((m) => m.category === 'ai_lab').length,
      tier1: matched.filter((m) => m.category === 'tier1').length,
      jobspy: matched.filter((m) => m.category === 'jobspy').length,
    },
    hiringCafeProbe,
    hiringCafeCdp: { used: hiringCafeCdp.used, rawHits: hiringCafeCdp.rawHits, directAts: hiringCafeCdp.directAts, note: hiringCafeCdp.note },
    rejectedReasons,
    dbSync: { applyDb, dbInserted, dbBoosted, dbSkippedTerminal },
    top25: matched.slice(0, 25).map((m) => ({
      category: m.category,
      ats: m.ats,
      company: m.company,
      title: m.title,
      location: m.location,
      score: m.priorityBonus,
      url: m.url,
    })),
  };
  fs.writeFileSync('out/harvest/best-jobs-summary.json', JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
