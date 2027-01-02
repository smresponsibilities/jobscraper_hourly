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
import { fileURLToPath } from 'node:url';
import { connectCdp, ensureAnchorAndCloseTab, openTab } from '../scratch/lib/cdp.mjs';
import { evaluateCandidateJobFit } from '../src/autoapply/candidate-fit-filter.js';
import { isSupportedDirectAtsJobUrl } from '../src/autoapply/preflight.js';
import { unwrapDirectAtsApplicationUrl } from '../src/autoapply/url-unwrapper.js';
import { classifyJobTitlesBatch } from '../scratch/lib/semantic-router.mjs';
import { TIER_0_HIGH_YIELD_BOARDS } from './harvest-100-hourly-jobs.js';

export interface BoardSpec {
  ats: 'greenhouse' | 'ashby' | 'lever' | 'smartrecruiters' | 'workable' | 'breezy' | 'teamtailor' | 'recruitee';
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

export interface RawPosting {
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

export async function fetchBoardPostings(board: BoardSpec): Promise<{ postings: RawPosting[]; status: number }> {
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
  if (board.ats === 'workable') {
    const { status, data } = await fetchJson(`https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(board.slug)}`);
    const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
    return {
      status,
      postings: jobs
        .filter((j: any) => j?.shortcode)
        .map((j: any) => {
          const locList = Array.isArray(j.locations)
            ? j.locations.map((l: any) => [l?.city, l?.region, l?.country].filter(Boolean).join(', ')).filter(Boolean)
            : [];
          const baseLoc = [j.city, j.state, j.country, ...locList].filter(Boolean).join(', ');
          const loc = j.telecommuting && !/\bremote\b/i.test(baseLoc) ? [baseLoc, 'Remote'].filter(Boolean).join(', ') : baseLoc;
          return {
            source: `workable:${board.slug}`,
            category: board.category,
            title: String(j.title || '').trim(),
            company: board.name,
            location: loc,
            url: `https://apply.workable.com/${encodeURIComponent(board.slug)}/j/${encodeURIComponent(String(j.shortcode))}/apply`,
            postedAt: String(j.published_on || j.created_at || '').trim(),
            isRemote: Boolean(j.telecommuting),
          };
        }),
    };
  }
  if (board.ats === 'breezy') {
    const { status, data } = await fetchJson(`https://${encodeURIComponent(board.slug)}.breezy.hr/json`);
    const jobs = Array.isArray(data) ? data : [];
    return {
      status,
      postings: jobs
        .filter((j: any) => j?.url)
        .map((j: any) => ({
          source: `breezy:${board.slug}`,
          category: board.category,
          title: String(j.name || '').trim(),
          company: board.name,
          location: [j.location?.name, j.location?.city, j.location?.country?.name, j.location?.is_remote ? 'Remote' : ''].filter(Boolean).join(', '),
          url: String(j.url || '').trim(),
          postedAt: String(j.published_date || '').trim(),
          isRemote: Boolean(j.location?.is_remote),
        })),
    };
  }
  if (board.ats === 'teamtailor') {
    const { status, data } = await fetchJson(`https://${encodeURIComponent(board.slug)}.teamtailor.com/jobs.json`);
    const jobs = Array.isArray(data?.jobs) ? data.jobs : Array.isArray(data) ? data : [];
    return {
      status,
      postings: jobs
        .filter((j: any) => j?.id || j?.url || j?.links?.careersite_job_url)
        .map((j: any) => {
          const locList = Array.isArray(j.locations)
            ? j.locations.map((l: any) => [l?.city, l?.country, l?.name].filter(Boolean).join(', ')).filter(Boolean)
            : [];
          const remoteStr = /fully|remote/i.test(String(j.remote_status || '')) ? 'Remote' : '';
          const loc = Array.from(new Set([j.location, ...locList, remoteStr].map((x) => String(x || '').trim()).filter(Boolean))).join(', ');
          const rawUrl = String(j.links?.careersite_job_url || j.url || '');
          const url = /teamtailor\.com\/jobs\//i.test(rawUrl)
            ? rawUrl
            : j.id
            ? `https://${encodeURIComponent(board.slug)}.teamtailor.com/jobs/${encodeURIComponent(String(j.id))}`
            : rawUrl;
          return {
            source: `teamtailor:${board.slug}`,
            category: board.category,
            title: String(j.title || '').trim(),
            company: board.name,
            location: loc,
            url,
            postedAt: String(j.updated_at || j.created_at || '').trim(),
            isRemote: Boolean(remoteStr),
          };
        }),
    };
  }
  if (board.ats === 'recruitee') {
    const { status, data } = await fetchJson(`https://${encodeURIComponent(board.slug)}.recruitee.com/api/offers/`);
    const jobs = Array.isArray(data?.offers) ? data.offers : [];
    return {
      status,
      postings: jobs
        .filter((j: any) => j?.careers_url || j?.slug)
        .map((j: any) => ({
          source: `recruitee:${board.slug}`,
          category: board.category,
          title: String(j.title || '').trim(),
          company: board.name,
          location: Array.from(new Set([j.location, j.city, j.country, j.remote ? 'Remote' : ''].map((x) => String(x || '').trim()).filter(Boolean))).join(', '),
          url: String(j.careers_url || `https://${encodeURIComponent(board.slug)}.recruitee.com/o/${encodeURIComponent(String(j.slug))}`),
          postedAt: String(j.published_at || j.created_at || '').trim(),
          isRemote: Boolean(j.remote),
        })),
    };
  }
  if (board.ats === 'smartrecruiters') {
    const { status, data } = await fetchJson(`https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(board.slug)}/postings?limit=100`);
    const jobs = Array.isArray(data?.content) ? data.content : [];
    return {
      status,
      postings: jobs
        .filter((j: any) => j?.id)
        .map((j: any) => ({
          source: `smartrecruiters:${board.slug}`,
          category: board.category,
          title: String(j.name || '').trim(),
          company: board.name,
          location: [j.location?.city, j.location?.region, j.location?.country, j.location?.remote ? 'Remote' : ''].filter(Boolean).join(', '),
          url: `https://jobs.smartrecruiters.com/${encodeURIComponent(board.slug)}/${encodeURIComponent(String(j.id))}`,
          postedAt: String(j.releasedDate || '').trim(),
          isRemote: Boolean(j.location?.remote),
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

const HC_SOURCE_TO_ATS: Record<string, BoardSpec['ats']> = {
  grnhse: 'greenhouse',
  greenhouse: 'greenhouse',
  ashby: 'ashby',
  lever: 'lever',
  smartrecruiters: 'smartrecruiters',
  breezy: 'breezy',
  teamtailor: 'teamtailor',
  recruitee: 'recruitee',
  workable: 'workable',
};

function extractHiringCafeRealId(rawId: string): { parts: string[]; tail: string } {
  const parts = String(rawId || '').split(/_{2,3}/).map((s) => s.trim()).filter(Boolean);
  return { parts, tail: parts.length >= 3 ? (parts[parts.length - 1] ?? '') : '' };
}

export function canonicalAtsDedupKey(rawUrl: string): string {
  const s = String(rawUrl || '').trim();
  try {
    const u = new URL(s);
    const host = u.hostname.toLowerCase();
    if (host === 'job-boards.greenhouse.io') u.hostname = 'boards.greenhouse.io';
    else if (host === 'job-boards.eu.greenhouse.io') u.hostname = 'boards.eu.greenhouse.io';
    if (u.hostname.endsWith('greenhouse.io') && /\/jobs\/\d+/i.test(u.pathname)) {
      u.searchParams.delete('gh_jid');
    }
    u.pathname = u.pathname.replace(/\/+$/, '');
    return u.toString().toLowerCase();
  } catch {
    return s.replace(/\/+$/, '').toLowerCase();
  }
}

export function hiringCafeHitToAtsUrl(hit: any): string {
  const applyUrl = unwrapDirectAtsApplicationUrl(String(hit?.apply_url || '').trim());
  if (/^https?:\/\//i.test(applyUrl) && isSupportedDirectAtsJobUrl(applyUrl)) return applyUrl;
  const source = String(hit?.source || '').trim().toLowerCase();
  const ats = HC_SOURCE_TO_ATS[source];
  const boardToken = String(hit?.board_token || '').trim();
  const reqId = String(hit?.requisition_id || '').trim();
  const rawId = String(hit?.id || hit?.objectID || '').trim();
  const { parts, tail } = extractHiringCafeRealId(rawId);
  if (!boardToken || !ats) return '';

  // Note: HiringCafe obfuscates `requisition_id` into a 16-char click hash (`/applyclick/0/<hash>`).
  // The real ATS job ID lives in `hit.id` / `hit.objectID` (`<source>___<token>___<realId>`).
  if (ats === 'greenhouse') {
    const jobNum = /^\d+$/.test(tail) ? tail : /^\d+$/.test(reqId) ? reqId : '';
    if (jobNum) return `https://boards.greenhouse.io/${encodeURIComponent(boardToken)}/jobs/${jobNum}`;
  }
  if (ats === 'ashby') {
    const uid = /^[0-9a-f-]{36}$/i.test(tail) ? tail : /^[0-9a-f-]{36}$/i.test(reqId) ? reqId : '';
    if (uid) return `https://jobs.ashbyhq.com/${encodeURIComponent(boardToken)}/${uid}/application`;
  }
  if (ats === 'lever') {
    const uid = /^[0-9a-f-]{36}$/i.test(tail) ? tail : /^[0-9a-f-]{36}$/i.test(reqId) ? reqId : '';
    if (uid) return `https://jobs.lever.co/${encodeURIComponent(boardToken)}/${uid}/apply`;
  }
  if (ats === 'breezy') {
    const bid = parts.length >= 3 && /^[a-z0-9-]+$/i.test(tail) && tail !== reqId ? tail : '';
    if (bid) return `https://${encodeURIComponent(boardToken)}.breezy.hr/p/${encodeURIComponent(bid)}/apply`;
  }
  if (ats === 'teamtailor') {
    const tid = /^\d+$/.test(tail) ? tail : /^\d+$/.test(reqId) ? reqId : '';
    if (tid) return `https://${encodeURIComponent(boardToken)}.teamtailor.com/jobs/${tid}`;
  }
  // Recruitee, Workable shortcodes, and SmartRecruiters numeric IDs are fetched cleanly from their
  // JSON board endpoints via discoveredBoards instead of guessing URLs from HiringCafe hashes.
  return '';
}

export function formatHiringCafeLocation(v5: any): string {
  const baseLoc = String(v5?.formatted_workplace_location || '').trim();
  const wwOk = Boolean(v5?.is_workplace_worldwide_ok);
  if (!baseLoc) return wwOk ? 'Remote - Global' : '';
  if (wwOk && /^(?:remote|anywhere|worldwide|flexible)\b/i.test(baseLoc) && !/\b(?:global|worldwide|india)\b/i.test(baseLoc)) {
    return `${baseLoc}; Global Remote`;
  }
  return baseLoc;
}

function buildHiringCafeNextDataUrl(
  buildId: string,
  query: string,
  page = 1,
  remoteGlobal = false,
  extraState: Record<string, any> = {}
): string {
  const searchState = remoteGlobal
    ? {
        searchQuery: query,
        sortBy: 'date',
        workplaceTypes: ['Remote'],
        defaultToUserLocation: false,
        ...extraState,
      }
    : {
        searchQuery: query,
        sortBy: 'date',
        selectedPlaceDetail: {
          formatted_address: 'India',
          short_address: 'India',
          address_components: [{ long_name: 'India', short_name: 'IN', types: ['country'] }],
        },
        ...extraState,
      };
  return `/_next/data/${encodeURIComponent(buildId)}/classic.json?page=${Math.max(1, Number(page || 1))}&searchState=${encodeURIComponent(JSON.stringify(searchState))}`;
}

async function harvestHiringCafeViaCdp(port = 9333, pagesPerQuery = 5): Promise<{
  used: boolean;
  rawHits: number;
  directAts: number;
  discoveredBoards: BoardSpec[];
  postings: Array<RawPosting & { minYoe?: number | null }>;
  note: string;
}> {
  try {
    const vRes = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
    if (!vRes.ok) return { used: false, rawHits: 0, directAts: 0, discoveredBoards: [], postings: [], note: 'Chrome CDP unavailable' };
  } catch {
    return { used: false, rawHits: 0, directAts: 0, discoveredBoards: [], postings: [], note: 'Chrome CDP unavailable' };
  }

  const indiaQueries = [
    'Software Engineer',
    'Software Developer',
    'Backend Engineer',
    'Full Stack',
    'AI Engineer',
    'ML Engineer',
    'Data Engineer',
    'Data Scientist',
    'DevOps',
    'SDE',
    'Junior Software',
    'Associate Software',
    'Graduate Software',
    'Python',
    'Java',
    'Platform Engineer',
    'Quantitative',
  ];
  const remoteQueries = [
    'Software Engineer',
    'Backend Engineer',
    'AI Engineer',
    'Full Stack',
    'Data Engineer',
    'Python Developer',
    'Associate Software',
  ];
  const postings: Array<RawPosting & { minYoe?: number | null }> = [];
  const discoveredBoards: BoardSpec[] = [];
  const seenBoardKeys = new Set<string>();
  const seenIds = new Set<string>();
  let rawHits = 0;

  let tab: any = null;
  let cdp: any = null;
  try {
    tab = await openTab('https://hiringcafe.com/classic', port);
    cdp = await connectCdp(tab.webSocketDebuggerUrl);
    await cdp.send('Page.enable', {}, 4000);
    let buildId = '';
    for (let w = 0; w < 8; w++) {
      await new Promise((r) => setTimeout(r, 900));
      buildId = String(await cdp.evalJs('window.__NEXT_DATA__?.buildId || ""', { timeout: 3000 }).catch(() => '')).trim();
      if (buildId) break;
    }
    if (!buildId) {
      return { used: true, rawHits: 0, directAts: 0, discoveredBoards: [], postings: [], note: 'No __NEXT_DATA__.buildId on hiringcafe.com/classic' };
    }

    const reqPaths: string[] = [];
    const juniorFilter = {
      seniorityLevel: ['No Prior Experience Required', 'Entry Level', 'Associate'],
      departments: ['Engineering', 'Software Development', 'Information Technology', 'Data and Analytics'],
    };
    for (let page = 1; page <= 5; page++) {
      reqPaths.push(buildHiringCafeNextDataUrl(buildId, '', page, false, juniorFilter));
    }
    for (let page = 1; page <= 3; page++) {
      reqPaths.push(buildHiringCafeNextDataUrl(buildId, '', page, true, juniorFilter));
    }
    for (let page = 1; page <= 8; page++) {
      reqPaths.push(buildHiringCafeNextDataUrl(buildId, '', page, false));
    }
    for (let page = 1; page <= 5; page++) {
      reqPaths.push(buildHiringCafeNextDataUrl(buildId, '', page, true));
    }
    for (const q of indiaQueries) {
      for (let page = 1; page <= pagesPerQuery; page++) {
        reqPaths.push(buildHiringCafeNextDataUrl(buildId, q, page, false));
      }
    }
    for (const q of remoteQueries) {
      for (let page = 1; page <= 3; page++) {
        reqPaths.push(buildHiringCafeNextDataUrl(buildId, q, page, true));
      }
    }

    const hits: any[] = [];
    const ssrInitial: any[] = await cdp.evalJs(`(() => (window.__NEXT_DATA__?.props?.pageProps?.ssrHits || []).map((h) => ({
      id: h.id || h.objectID || '',
      objectID: h.objectID || '',
      source: h.source,
      board_token: h.board_token,
      requisition_id: h.requisition_id,
      apply_url: h.apply_url,
      is_expired: h.is_expired,
      minYoe: h.v5_processed_job_data?.min_industry_and_role_yoe ?? null,
      title: h.job_information?.title || h.v5_processed_job_data?.core_job_title || '',
      company: h.v5_processed_job_data?.company_name || h.attributed_org_card?.aliases?.[0] || h.board_token || '',
      v5loc: h.v5_processed_job_data?.formatted_workplace_location || '',
      worldwideOk: Boolean(h.v5_processed_job_data?.is_workplace_worldwide_ok),
      postedAt: h.v5_processed_job_data?.estimated_publish_date || '',
    })))()`, { timeout: 5000 }).catch(() => []);
    hits.push(...ssrInitial);

    for (let i = 0; i < reqPaths.length; i += 6) {
      const batch = reqPaths.slice(i, i + 6);
      const batchHits: any[] = await cdp.evalJs(`(async () => {
        const urls = ${JSON.stringify(batch)};
        const out = [];
        await Promise.all(urls.map(async (u) => {
          try {
            const r = await fetch(u);
            if (!r.ok) return;
            const j = await r.json();
            for (const h of (j?.pageProps?.ssrHits || [])) {
              out.push({
                id: h.id || h.objectID || '',
                objectID: h.objectID || '',
                source: h.source,
                board_token: h.board_token,
                requisition_id: h.requisition_id,
                apply_url: h.apply_url,
                is_expired: h.is_expired,
                minYoe: h.v5_processed_job_data?.min_industry_and_role_yoe ?? null,
                title: h.job_information?.title || h.v5_processed_job_data?.core_job_title || '',
                company: h.v5_processed_job_data?.company_name || h.attributed_org_card?.aliases?.[0] || h.board_token || '',
                v5loc: h.v5_processed_job_data?.formatted_workplace_location || '',
                worldwideOk: Boolean(h.v5_processed_job_data?.is_workplace_worldwide_ok),
                postedAt: h.v5_processed_job_data?.estimated_publish_date || '',
              });
            }
          } catch {}
        }));
        return out;
      })()`, { timeout: 15000 }).catch(() => []);
      hits.push(...batchHits);
    }

    rawHits = hits.length;
    for (const h of hits) {
      const hid = String(h.id || `${h.source}:${h.board_token}:${h.requisition_id}:${h.title}`).trim();
      if (h.is_expired || (hid && seenIds.has(hid))) continue;
      if (hid) seenIds.add(hid);

      const ats = HC_SOURCE_TO_ATS[String(h.source || '').trim().toLowerCase()];
      const tok = String(h.board_token || '').trim();
      if (ats && tok && !/[/?#]/.test(tok)) {
        const bKey = `${ats}:${tok.toLowerCase()}`;
        if (!seenBoardKeys.has(bKey)) {
          seenBoardKeys.add(bKey);
          discoveredBoards.push({
            ats,
            slug: tok,
            name: String(h.company || tok).trim() || tok,
            category: 'tier1',
          });
        }
      }

      const atsUrl = hiringCafeHitToAtsUrl(h);
      if (!atsUrl) continue;
      const formattedLoc = formatHiringCafeLocation({
        formatted_workplace_location: h.v5loc,
        is_workplace_worldwide_ok: h.worldwideOk,
      });
      postings.push({
        source: `hiringcafe:${h.source || 'unknown'}`,
        category: 'tier1',
        title: String(h.title || '').trim(),
        company: String(h.company || '').trim() || 'Unknown',
        location: formattedLoc,
        url: atsUrl,
        postedAt: String(h.postedAt || ''),
        isRemote: /remote|worldwide/i.test(formattedLoc),
        minYoe: typeof h.minYoe === 'number' && Number.isFinite(h.minYoe) ? h.minYoe : null,
      });
    }
  } catch {
  } finally {
    try { cdp?.close(); } catch {}
    if (tab?.id) await ensureAnchorAndCloseTab(tab.id, port).catch(() => {});
  }
  return {
    used: true,
    rawHits,
    directAts: postings.length,
    discoveredBoards,
    postings,
    note: `Date-sorted _next/data/classic.json (${indiaQueries.length}x${pagesPerQuery} IN + ${remoteQueries.length}x3 Remote + entry-level filter) via Chrome CDP`,
  };
}

export async function runBestJobsHarvest({
  applyDb = false,
  withJobspy = false,
  withHiringCafeCdp = false,
  jobspyPath = 'out/harvest/jobspy-latest.json',
  dbPath = 'state/autoapply/portal-review/queue.sqlite',
}: {
  applyDb?: boolean;
  withJobspy?: boolean;
  withHiringCafeCdp?: boolean;
  jobspyPath?: string;
  dbPath?: string;
} = {}) {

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
    const dedupKey = canonicalAtsDedupKey(norm);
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
  const hiringCafeCdp = withHiringCafeCdp ? await harvestHiringCafeViaCdp() : { used: false, rawHits: 0, directAts: 0, discoveredBoards: [] as BoardSpec[], postings: [] as RawPosting[], note: 'skipped (--with-hiringcafe-cdp not set)' };

  const existingBoardSet = new Set(boards.map((b) => `${b.ats}:${b.slug.toLowerCase()}`));
  const companiesPath = path.resolve('companies.json');
  const companiesBoardSet = new Set<string>();
  let companiesRaw: any = null;
  let companiesList: any[] = [];
  let companiesWrapped = false;
  if (fs.existsSync(companiesPath)) {
    try {
      companiesRaw = JSON.parse(fs.readFileSync(companiesPath, 'utf8'));
      companiesWrapped = !Array.isArray(companiesRaw) && Array.isArray(companiesRaw?.companies);
      companiesList = companiesWrapped ? companiesRaw.companies : (Array.isArray(companiesRaw) ? companiesRaw : []);
      for (const it of companiesList) {
        const a = String(it.ats || it.provider || it.type || '').toLowerCase();
        const s = String(it.token || it.slug || it.board || it.id || '').toLowerCase();
        if (a && s) companiesBoardSet.add(`${a}:${s}`);
      }
    } catch {}
  }
  const newHcBoards = (hiringCafeCdp.discoveredBoards || []).filter((b) => {
    const k = `${b.ats}:${b.slug.toLowerCase()}`;
    return !existingBoardSet.has(k) && !companiesBoardSet.has(k);
  }).slice(0, 180);
  // Existing Workable/SmartRecruiters/Recruitee boards found in HiringCafe hits cannot build direct URLs from HC requisition_id hashes alone; refresh their open JSON jobs directly too.
  const knownHashBoards = (hiringCafeCdp.discoveredBoards || []).filter((b) => {
    const k = `${b.ats}:${b.slug.toLowerCase()}`;
    return !existingBoardSet.has(k) && companiesBoardSet.has(k) && (b.ats === 'workable' || b.ats === 'smartrecruiters' || b.ats === 'recruitee');
  }).slice(0, 60);
  const hcBoardPostings: RawPosting[] = [];
  const verifiedNewHcBoards: BoardSpec[] = [];
  const nonWorkableHc = [...newHcBoards, ...knownHashBoards].filter((b) => b.ats !== 'workable');
  const workableHc = [...newHcBoards, ...knownHashBoards].filter((b) => b.ats === 'workable');
  const newHcKeySet = new Set(newHcBoards.map((b) => `${b.ats}:${b.slug.toLowerCase()}`));
  for (let i = 0; i < nonWorkableHc.length; i += 14) {
    const slice = nonWorkableHc.slice(i, i + 14);
    const settled = await Promise.all(slice.map(async (b) => ({ b, res: await fetchBoardPostings(b).catch(() => ({ status: 0, postings: [] as RawPosting[] })) })));
    for (const { b, res: item } of settled) {
      if (item.status === 200 && item.postings.length > 0 && newHcKeySet.has(`${b.ats}:${b.slug.toLowerCase()}`)) verifiedNewHcBoards.push(b);
      hcBoardPostings.push(...item.postings);
    }
  }
  for (let i = 0; i < workableHc.length; i += 2) {
    const slice = workableHc.slice(i, i + 2);
    const settled = await Promise.all(slice.map(async (b) => ({ b, res: await fetchBoardPostings(b).catch(() => ({ status: 0, postings: [] as RawPosting[] })) })));
    let hit429 = false;
    for (const { b, res: item } of settled) {
      if (item.status === 429) hit429 = true;
      if (item.status === 200 && item.postings.length > 0 && newHcKeySet.has(`${b.ats}:${b.slug.toLowerCase()}`)) verifiedNewHcBoards.push(b);
      hcBoardPostings.push(...item.postings);
    }
    if (hit429) break;
  }
  if (applyDb && verifiedNewHcBoards.length > 0 && companiesList.length > 0) {
    let addedBoards = 0;
    for (const b of verifiedNewHcBoards) {
      const k = `${b.ats}:${b.slug.toLowerCase()}`;
      if (companiesBoardSet.has(k)) continue;
      companiesBoardSet.add(k);
      companiesList.push({ name: b.name, ats: b.ats, industry: 'tech', source: 'hiringcafe_cdp', token: b.slug });
      addedBoards++;
    }
    if (addedBoards > 0) {
      try {
        fs.writeFileSync(companiesPath, JSON.stringify(companiesWrapped ? { ...companiesRaw, companies: companiesList } : companiesList, null, 2) + '\n', 'utf8');
      } catch {}
    }
  }

  for (const hcPost of [...hiringCafeCdp.postings, ...hcBoardPostings]) {
    if (typeof (hcPost as any).minYoe === 'number' && (hcPost as any).minYoe > 2) {
      rejectedReasons.hiringcafe_yoe_over_2 = (rejectedReasons.hiringcafe_yoe_over_2 || 0) + 1;
      continue;
    }
    const norm = unwrapDirectAtsApplicationUrl(hcPost.url).trim();
    if (!isSupportedDirectAtsJobUrl(norm)) continue;
    const dedupKey = canonicalAtsDedupKey(norm);
    if (seenUrls.has(dedupKey)) continue;
    const fit = evaluateCandidateJobFit({ title: hcPost.title, company: hcPost.company, location: hcPost.location, url: norm });
    if (!fit.allowed) {
      const rKey = `hc_${fit.reason || 'fit_rejected'}`;
      rejectedReasons[rKey] = (rejectedReasons[rKey] || 0) + 1;
      continue;
    }
    if (!fit.isIndia && !hcPost.isRemote && !/\b(?:remote|anywhere|global|worldwide|india)\b/i.test(hcPost.location || '')) {
      rejectedReasons.hc_non_india_non_remote = (rejectedReasons.hc_non_india_non_remote || 0) + 1;
      continue;
    }
    seenUrls.add(dedupKey);
    matched.push({ ...hcPost, url: norm, ats: inferAts(norm), priorityBonus: fit.priorityBonus + 1000, isBengaluru: fit.isBengaluru, isIndia: fit.isIndia });
  }

  // Semantic title gate: drop clearly non-tech titles that slip past regex rules before DB insert.
  let semanticRejected = 0;
  if (matched.length > 0) {
    try {
      const verdicts = await classifyJobTitlesBatch(
        matched.map((m) => m.title),
        { offlineOnly: process.env.AUTOAPPLY_SEMANTIC_OFFLINE === '1' }
      );
      const kept: typeof matched = [];
      for (let i = 0; i < matched.length; i++) {
        const item = matched[i];
        if (!item) continue;
        const verdict = verdicts[i];
        if (verdict && verdict.allowed === false) {
          semanticRejected++;
          rejectedReasons.semantic_non_tech = (rejectedReasons.semantic_non_tech || 0) + 1;
          continue;
        }
        kept.push(item);
      }
      matched.length = 0;
      matched.push(...kept);
    } catch {}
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
        existingByUrl.set(canonicalAtsDedupKey(u), rec);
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
        const existing = existingByUrl.get(job.url) || existingByUrl.get(job.url.replace(/\/$/, '')) || existingByUrl.get(canonicalAtsDedupKey(job.url));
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
          const postedAgeMs = Date.parse(String(job.postedAt || p.postedAt || p.publishedAt || '')) || 0;
          const isZombieOver540d = postedAgeMs > 0 && (Date.now() - postedAgeMs) > 540 * 86400_000;
          if (!isZombieOver540d) p.boostedAt = nowIso;
          else delete p.boostedAt;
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
    hiringCafeCdp: { used: hiringCafeCdp.used, rawHits: hiringCafeCdp.rawHits, directAts: hiringCafeCdp.directAts, discoveredBoards: newHcBoards.length, boardPostings: hcBoardPostings.length, note: hiringCafeCdp.note },
    rejectedReasons,
    semanticRejected,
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
  return summary;
}

if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const jobspyArgIdx = args.indexOf('--jobspy');
  runBestJobsHarvest({
    applyDb: args.includes('--apply-db'),
    withJobspy: args.includes('--with-jobspy'),
    withHiringCafeCdp: args.includes('--with-hiringcafe-cdp'),
    jobspyPath: (jobspyArgIdx >= 0 ? args[jobspyArgIdx + 1] : undefined) || 'out/harvest/jobspy-latest.json',
  })
    .then((summary) => console.log(JSON.stringify(summary, null, 2)))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
