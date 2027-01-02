/**
 * Harvest direct-ATS jobs and discover brand-new live company boards from non-standard
 * VC portfolio networks (Consider + Getro), Paradigm, a16z, Levels.fyi India, and SimplifyJobs.
 * Zero browser needed: pure HTTP JSON/HTML extraction -> fit filter -> semantic title gate -> queue DB.
 *
 * Usage:
 *   npx tsx scripts/harvest-vc-portfolios.ts --add-boards --apply-db
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { evaluateCandidateJobFit } from '../src/autoapply/candidate-fit-filter.js';
import { isSupportedDirectAtsJobUrl } from '../src/autoapply/preflight.js';
import { unwrapDirectAtsApplicationUrl } from '../src/autoapply/url-unwrapper.js';
import { classifyJobTitlesBatch } from '../scratch/lib/semantic-router.mjs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36';
const ISOLATED_SLUGS = new Set(['stripe', 'avoca', 'ssctech', 'paypal', 'agency', 'invisible']);

const CONSIDER_BOARDS: Array<{ name: string; base: string; id: string }> = [
  { name: 'sequoia', base: 'https://jobs.sequoiacap.com', id: 'sequoia-capital' },
  { name: 'lightspeed', base: 'https://jobs.lsvp.com', id: 'lightspeed' },
  { name: 'bessemer', base: 'https://jobs.bvp.com', id: 'bessemer-ventures' },
  { name: 'kleiner', base: 'https://jobs.kleinerperkins.com', id: 'kleiner-perkins' },
  { name: 'felicis', base: 'https://jobs.felicis.com', id: 'felicis' },
  { name: 'usv', base: 'https://jobs.usv.com', id: 'union-square-ventures' },
  { name: 'gv', base: 'https://jobs.gv.com', id: 'gv' },
  { name: 'firstround', base: 'https://jobs.firstround.com', id: 'first-round-capital' },
];

const GETRO_BOARDS: Array<{ name: string; base: string; knownCollectionId?: string }> = [
  { name: '3one4capital', base: 'https://jobs.3one4capital.com', knownCollectionId: '51275' },
  { name: 'thrivecap', base: 'https://jobs.thrivecap.com' },
  { name: 'khosla', base: 'https://jobs.khoslaventures.com' },
  { name: 'battery', base: 'https://jobs.battery.com' },
  { name: 'insight', base: 'https://jobs.insightpartners.com' },
  { name: 'menlovc', base: 'https://jobs.menlovc.com' },
  { name: 'solana', base: 'https://jobs.solana.com' },
];

const HTML_BOARD_SOURCES: Array<{ name: string; url: string }> = [
  { name: 'paradigm', url: 'https://jobs.paradigm.xyz/jobs' },
  { name: 'a16z', url: 'https://jobs.a16z.com/' },
  { name: 'levels_fyi_india', url: 'https://www.levels.fyi/jobs?locationSlug=india' },
];

const SIMPLIFY_FEEDS: Array<{ name: string; url: string }> = [
  { name: 'simplify_newgrad', url: 'https://raw.githubusercontent.com/SimplifyJobs/New-Grad-Positions/dev/.github/scripts/listings.json' },
  { name: 'simplify_intern2027', url: 'https://raw.githubusercontent.com/SimplifyJobs/Summer2027-Internships/dev/.github/scripts/listings.json' },
];

type FastAts = 'greenhouse' | 'ashby' | 'lever' | 'smartrecruiters' | 'workable';

interface RawJob {
  source: string;
  company: string;
  title: string;
  location: string;
  url: string;
  postedAt: string;
  isRemote?: boolean;
}

interface BoardRef {
  ats: FastAts;
  slug: string;
  name: string;
  source: string;
}

function inferAts(url: string): string {
  if (/greenhouse\.io/i.test(url)) return 'greenhouse';
  if (/ashbyhq\.com/i.test(url)) return 'ashby';
  if (/lever\.co/i.test(url)) return 'lever';
  if (/smartrecruiters\.com/i.test(url)) return 'smartrecruiters';
  if (/workable\.com/i.test(url)) return 'workable';
  if (/breezy\.hr/i.test(url)) return 'breezy';
  if (/teamtailor\.com/i.test(url)) return 'teamtailor';
  if (/recruitee\.com/i.test(url)) return 'recruitee';
  if (/myworkdayjobs\.com|myworkdaysite\.com/i.test(url)) return 'workday';
  return 'other';
}

function extractBoardFromUrl(rawUrl: string, fallbackName = '', source = ''): BoardRef | null {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    const parts = u.pathname.split('/').filter(Boolean);
    if (/(?:job-)?boards(?:\.eu)?\.greenhouse\.io$/i.test(host)) {
      const slug = parts[0] === 'embed' ? (u.searchParams.get('for') || '') : (parts[0] || '');
      if (slug && !ISOLATED_SLUGS.has(slug.toLowerCase()) && /^[a-z0-9][a-z0-9_-]{1,60}$/i.test(slug)) {
        return { ats: 'greenhouse', slug, name: fallbackName || slug, source };
      }
    } else if (/^jobs\.ashbyhq\.com$/i.test(host)) {
      const slug = parts[0] || '';
      if (slug && !ISOLATED_SLUGS.has(slug.toLowerCase()) && /^[a-z0-9][a-z0-9._-]{1,60}$/i.test(slug)) {
        return { ats: 'ashby', slug, name: fallbackName || slug, source };
      }
    } else if (/^jobs\.lever\.co$/i.test(host)) {
      const slug = parts[0] || '';
      if (slug && !ISOLATED_SLUGS.has(slug.toLowerCase()) && /^[a-z0-9][a-z0-9_-]{1,60}$/i.test(slug)) {
        return { ats: 'lever', slug, name: fallbackName || slug, source };
      }
    } else if (/^jobs\.smartrecruiters\.com$/i.test(host)) {
      const slug = parts[0] === 'oneclick-ui' ? (parts[2] || '') : (parts[0] || '');
      if (slug && !/^(?:company|publication|session)$/i.test(slug) && /^[a-z0-9][a-z0-9._-]{1,60}$/i.test(slug)) {
        return { ats: 'smartrecruiters', slug, name: fallbackName || slug, source };
      }
    } else if (/^apply\.workable\.com$/i.test(host)) {
      const slug = parts[0] || '';
      if (slug && !/^(?:api|j)$/i.test(slug) && /^[a-z0-9][a-z0-9_-]{1,60}$/i.test(slug)) {
        return { ats: 'workable', slug, name: fallbackName || slug, source };
      }
    }
  } catch {}
  return null;
}

function canonicalKeyForUrl(rawUrl: string): string {
  const s = String(rawUrl || '').trim();
  const gh = s.match(/(?:greenhouse\.io\/[^/]+\/jobs\/|[?&](?:token|gh_jid)=)(\d{5,})/i);
  if (gh && /greenhouse\.io/i.test(s)) return `gh:${gh[1]}`;
  const ash = s.match(/ashbyhq\.com\/([^/]+)\/([0-9a-f-]{36})/i);
  if (ash) return `ashby:${ash[1].toLowerCase()}:${ash[2].toLowerCase()}`;
  const lev = s.match(/lever\.co\/([^/]+)\/([0-9a-f-]{36})/i);
  if (lev) return `lever:${lev[1].toLowerCase()}:${lev[2].toLowerCase()}`;
  try {
    const u = new URL(s);
    return `${u.hostname.toLowerCase()}${u.pathname.replace(/\/+(?:apply|application)?$/i, '').replace(/\/+$/, '').toLowerCase()}`;
  } catch {
    return s.toLowerCase().replace(/\/+$/, '');
  }
}

async function fetchConsiderBoard(board: { name: string; base: string; id: string }): Promise<{ jobs: RawJob[]; total: number; ok: boolean }> {
  const jobs: RawJob[] = [];
  try {
    const r1 = await fetch(`${board.base}/jobs`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(8000) });
    if (!r1.ok) return { jobs, total: 0, ok: false };
    const cookies = (r1.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
    const html = await r1.text();
    const csrf = (html.match(/"csrfToken"\s*:\s*"([^"]+)"/) || html.match(/name="csrf-token"\s+content="([^"]+)"/) || [])[1] || '';
    if (!csrf) return { jobs, total: 0, ok: false };

    let total = 0;
    const queries = [
      { promoteFeatured: false, locations: ['India'] },
      { promoteFeatured: false, locations: ['Remote'] },
    ];
    for (const q of queries) {
      const maxPages = q.locations[0] === 'India' ? 40 : 10;
      let fetchedForQuery = 0;
      let queryTotal = 0;
      for (let page = 0; page < maxPages; page++) {
        const r2 = await fetch(`${board.base}/api-boards/search-jobs`, {
          method: 'POST',
          headers: {
            'User-Agent': UA,
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Cookie: cookies,
            'x-csrf-token': csrf,
          },
          body: JSON.stringify({
            meta: { size: 50, ...(page > 0 ? { offset: page * 50 } : {}) },
            board: { id: board.id, isParent: true },
            query: q,
          }),
          signal: AbortSignal.timeout(12_000),
        });
        if (!r2.ok) break;
        const data: any = await r2.json().catch(() => null);
        const batch = Array.isArray(data?.jobs) ? data.jobs : [];
        if (page === 0) queryTotal = Number(data?.total || batch.length);
        if (q.locations[0] === 'India' && page === 0) total = queryTotal;
        for (const j of batch) {
          const url = String(j?.applyUrl || j?.url || '').trim();
          if (!url) continue;
          const locs = Array.isArray(j?.locations) ? j.locations.join('; ') : String(j?.location || '');
          jobs.push({
            source: `consider:${board.name}`,
            company: String(j?.companyName || '').trim() || board.name,
            title: String(j?.title || '').trim(),
            location: locs || (j?.remote ? 'Remote' : ''),
            url,
            postedAt: j?.timeStamp ? String(j.timeStamp) : '',
            isRemote: Boolean(j?.remote || /remote/i.test(locs)),
          });
        }
        fetchedForQuery += batch.length;
        if (batch.length < 50 || (queryTotal > 0 && fetchedForQuery >= queryTotal)) break;
      }
    }
    return { jobs, total, ok: true };
  } catch {
    return { jobs, total: 0, ok: false };
  }
}

export function extractGetroCollectionId(html: string): string {
  return (String(html || '').match(/"networkId"\s*:\s*(\d{2,})|"collection_id"\s*:\s*(\d{2,})|collections\/(\d{3,})/) || []).slice(1).find(Boolean) || '';
}

async function fetchGetroBoard(board: { name: string; base: string; knownCollectionId?: string }): Promise<{ jobs: RawJob[]; collectionId: string; ok: boolean }> {
  const jobs: RawJob[] = [];
  let collectionId = board.knownCollectionId || '';
  try {
    if (!collectionId) {
      const r1 = await fetch(`${board.base}/jobs`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(8000) });
      if (!r1.ok) return { jobs, collectionId: '', ok: false };
      const html = await r1.text();
      collectionId = extractGetroCollectionId(html);
    }
    if (!collectionId) return { jobs, collectionId: '', ok: false };

    const filtersList = board.name === '3one4capital'
      ? [{}]
      : [{ searchable_locations: ['India'] }, { work_mode: 'remote' }];
    for (const extraFilter of filtersList) {
      const maxPages = Object.keys(extraFilter).length > 0 && 'work_mode' in extraFilter ? 4 : 12;
      for (let page = 0; page < maxPages; page++) {
        const r2 = await fetch(`https://api.getro.com/api/v2/collections/${collectionId}/search/jobs`, {
          method: 'POST',
          headers: { 'User-Agent': UA, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            hitsPerPage: 20,
            page,
            filters: { page, ...extraFilter },
          }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!r2.ok) break;
        const data: any = await r2.json().catch(() => null);
        const batch = Array.isArray(data?.results?.jobs) ? data.results.jobs : [];
        for (const j of batch) {
          const url = String(j?.url || j?.apply_url || '').trim();
          if (!url) continue;
          const locs = Array.isArray(j?.searchable_locations) ? j.searchable_locations.slice(0, 3).join('; ') : '';
          jobs.push({
            source: `getro:${board.name}`,
            company: String(j?.organization?.name || j?.company_name || '').trim() || board.name,
            title: String(j?.title || '').trim(),
            location: locs || (j?.work_mode === 'remote' ? 'Remote' : ''),
            url,
            postedAt: j?.created_at ? new Date(Number(j.created_at) * 1000).toISOString() : '',
            isRemote: j?.work_mode === 'remote' || /remote/i.test(locs),
          });
        }
        if (batch.length < 20) break;
      }
    }
    return { jobs, collectionId, ok: true };
  } catch {
    return { jobs, collectionId, ok: false };
  }
}

async function checkBoardHasLiveJobs(ats: FastAts, slug: string, timeoutMs = 4500): Promise<{ count: number; status: number }> {
  const s = encodeURIComponent(slug);
  let url = '';
  if (ats === 'greenhouse') url = `https://boards-api.greenhouse.io/v1/boards/${s}/jobs?content=false`;
  else if (ats === 'ashby') url = `https://api.ashbyhq.com/posting-api/job-board/${s}`;
  else if (ats === 'lever') url = `https://api.lever.co/v0/postings/${s}?mode=json&limit=5`;
  else if (ats === 'smartrecruiters') url = `https://api.smartrecruiters.com/v1/companies/${s}/postings?limit=5`;
  else if (ats === 'workable') url = `https://apply.workable.com/api/v1/widget/accounts/${s}`;
  else return { count: 0, status: 0 };
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return { count: 0, status: r.status };
    const data: any = await r.json().catch(() => null);
    if (!data) return { count: 0, status: r.status };
    if (Array.isArray(data)) return { count: data.length, status: r.status };
    if (Array.isArray(data.jobs)) return { count: data.jobs.length, status: r.status };
    if (Array.isArray(data.content)) return { count: data.content.length, status: r.status };
    return { count: 0, status: r.status };
  } catch {
    return { count: 0, status: 0 };
  }
}

async function fetchBoardPostings(board: BoardRef): Promise<RawJob[]> {
  const s = encodeURIComponent(board.slug);
  try {
    if (board.ats === 'greenhouse') {
      const r = await fetch(`https://boards-api.greenhouse.io/v1/boards/${s}/jobs?content=false`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(7000) });
      if (!r.ok) return [];
      const data: any = await r.json().catch(() => null);
      return (Array.isArray(data?.jobs) ? data.jobs : []).map((j: any) => {
        const abs = String(j.absolute_url || '').trim();
        const isEu = /\.eu\.greenhouse\.io/i.test(abs);
        const url = j.id ? `https://boards${isEu ? '.eu' : ''}.greenhouse.io/${s}/jobs/${j.id}` : abs;
        return {
          source: `vc_board:gh:${board.slug}`,
          company: board.name,
          title: String(j.title || '').trim(),
          location: String(j.location?.name || '').trim(),
          url,
          postedAt: String(j.updated_at || '').trim(),
        };
      });
    }
    if (board.ats === 'ashby') {
      const r = await fetch(`https://api.ashbyhq.com/posting-api/job-board/${s}`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(7000) });
      if (!r.ok) return [];
      const data: any = await r.json().catch(() => null);
      return (Array.isArray(data?.jobs) ? data.jobs : []).map((j: any) => ({
        source: `vc_board:ashby:${board.slug}`,
        company: board.name,
        title: String(j.title || '').trim(),
        location: String(j.location || j.locationName || (j.isRemote ? 'Remote' : '')).trim(),
        url: String(j.jobUrl || j.applyUrl || '').trim(),
        postedAt: String(j.publishedAt || '').trim(),
        isRemote: Boolean(j.isRemote),
      }));
    }
    if (board.ats === 'lever') {
      const r = await fetch(`https://api.lever.co/v0/postings/${s}?mode=json`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(7000) });
      if (!r.ok) return [];
      const data: any = await r.json().catch(() => null);
      return (Array.isArray(data) ? data : []).map((j: any) => ({
        source: `vc_board:lever:${board.slug}`,
        company: board.name,
        title: String(j.text || '').trim(),
        location: String(j.categories?.location || '').trim(),
        url: String(j.hostedUrl || j.applyUrl || '').trim(),
        postedAt: j.createdAt ? new Date(j.createdAt).toISOString() : '',
      }));
    }
    if (board.ats === 'smartrecruiters') {
      const r = await fetch(`https://api.smartrecruiters.com/v1/companies/${s}/postings?limit=100`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(7000) });
      if (!r.ok) return [];
      const data: any = await r.json().catch(() => null);
      return (Array.isArray(data?.content) ? data.content : [])
        .filter((j: any) => j?.id)
        .map((j: any) => ({
          source: `vc_board:smartrecruiters:${board.slug}`,
          company: board.name,
          title: String(j.name || '').trim(),
          location: [j.location?.city, j.location?.region, j.location?.country, j.location?.remote ? 'Remote' : ''].filter(Boolean).join(', '),
          url: `https://jobs.smartrecruiters.com/${s}/${encodeURIComponent(String(j.id))}`,
          postedAt: String(j.releasedDate || '').trim(),
          isRemote: Boolean(j.location?.remote),
        }));
    }
    if (board.ats === 'workable') {
      const r = await fetch(`https://apply.workable.com/api/v1/widget/accounts/${s}`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(7000) });
      if (!r.ok) return [];
      const data: any = await r.json().catch(() => null);
      return (Array.isArray(data?.jobs) ? data.jobs : [])
        .filter((j: any) => j?.shortcode)
        .map((j: any) => {
          const locs = Array.isArray(j.locations)
            ? j.locations.map((l: any) => [l?.city, l?.region, l?.country].filter(Boolean).join(', ')).filter(Boolean)
            : [];
          const baseLoc = [j.city, j.state, j.country, ...locs].filter(Boolean).join(', ');
          return {
            source: `vc_board:workable:${board.slug}`,
            company: board.name,
            title: String(j.title || '').trim(),
            location: j.telecommuting && !/\bremote\b/i.test(baseLoc) ? [baseLoc, 'Remote'].filter(Boolean).join(', ') : baseLoc,
            url: `https://apply.workable.com/${s}/j/${encodeURIComponent(String(j.shortcode))}/apply`,
            postedAt: String(j.published_on || j.created_at || '').trim(),
            isRemote: Boolean(j.telecommuting),
          };
        });
    }
  } catch {}
  return [];
}

export async function runVcPortfolioHarvest({
  applyDb = false,
  addBoards = false,
  dbPath = 'state/autoapply/portal-review/queue.sqlite',
  companiesPath = 'companies.json',
} = {}) {
  const allJobs: RawJob[] = [];
  const discoveredBoards = new Map<string, BoardRef>();
  const addDiscovered = (ref: BoardRef | null) => {
    if (!ref) return;
    const k = `${ref.ats}:${ref.slug.toLowerCase()}`;
    if (!discoveredBoards.has(k)) discoveredBoards.set(k, ref);
  };

  // 1. Consider VC portfolio boards (parallel, pure HTTP CSRF)
  const considerStats: Record<string, { ok: boolean; totalIndia: number; fetched: number }> = {};
  await Promise.all(CONSIDER_BOARDS.map(async (b) => {
    const res = await fetchConsiderBoard(b);
    considerStats[b.name] = { ok: res.ok, totalIndia: res.total, fetched: res.jobs.length };
    for (const j of res.jobs) {
      allJobs.push(j);
      addDiscovered(extractBoardFromUrl(j.url, j.company, j.source));
    }
  }));

  // 2. Getro VC portfolio boards (parallel, pure HTTP JSON)
  const getroStats: Record<string, { ok: boolean; collectionId: string; fetched: number }> = {};
  await Promise.all(GETRO_BOARDS.map(async (b) => {
    const res = await fetchGetroBoard(b);
    getroStats[b.name] = { ok: res.ok, collectionId: res.collectionId, fetched: res.jobs.length };
    for (const j of res.jobs) {
      allJobs.push(j);
      addDiscovered(extractBoardFromUrl(j.url, j.company, j.source));
    }
  }));

  // 3. Direct HTML ATS board link extraction (Paradigm, a16z, Levels.fyi India)
  const htmlStats: Record<string, number> = {};
  await Promise.all(HTML_BOARD_SOURCES.map(async (src) => {
    try {
      const r = await fetch(src.url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(10_000) });
      if (!r.ok) { htmlStats[src.name] = 0; return; }
      const html = await r.text();
      const links = [...new Set(html.match(/https?:\/\/(?:job-boards|boards|jobs)\.(?:eu\.)?(?:greenhouse\.io|ashbyhq\.com|lever\.co|smartrecruiters\.com)\/[a-zA-Z0-9._/-]+/gi) || [])];
      let added = 0;
      for (const link of links) {
        const ref = extractBoardFromUrl(link, '', src.name);
        if (ref) {
          addDiscovered(ref);
          added++;
        }
      }
      htmlStats[src.name] = added;
    } catch {
      htmlStats[src.name] = 0;
    }
  }));

  // 4. SimplifyJobs GitHub JSON feeds (active India/Remote jobs + massive board slug discovery)
  const simplifyStats: Record<string, { total: number; activeJobs: number; boardsFound: number }> = {};
  for (const feed of SIMPLIFY_FEEDS) {
    try {
      const r = await fetch(feed.url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(18_000) });
      if (!r.ok) continue;
      const list: any[] = await r.json().catch(() => []);
      let activeJobs = 0;
      let boardsFound = 0;
      for (const item of list) {
        const u = String(item?.url || '').trim();
        const co = String(item?.company_name || '').trim();
        const ref = extractBoardFromUrl(u, co, feed.name);
        if (ref) {
          addDiscovered(ref);
          boardsFound++;
        }
        if (!item?.active || item?.is_visible === false) continue;
        const locs: string[] = Array.isArray(item?.locations) ? item.locations : [];
        const locStr = locs.join('; ');
        if (!/india|bengaluru|bangalore|hyderabad|pune|mumbai|delhi|noida|gurgaon|gurugram|chennai|remote|anywhere/i.test(locStr)) continue;
        allJobs.push({
          source: feed.name,
          company: co || 'Unknown',
          title: String(item?.title || '').trim(),
          location: locStr,
          url: u,
          postedAt: item?.date_posted ? new Date(Number(item.date_posted) * 1000).toISOString() : '',
          isRemote: /remote|anywhere/i.test(locStr),
        });
        activeJobs++;
      }
      simplifyStats[feed.name] = { total: list.length, activeJobs, boardsFound };
    } catch {}
  }

  // 5. Verify NEW discovered boards against public ATS APIs and add to companies.json
  let verifiedNewBoards: BoardRef[] = [];
  let companiesBefore = 0;
  let companiesAfter = 0;
  if (fs.existsSync(companiesPath)) {
    const raw = JSON.parse(fs.readFileSync(companiesPath, 'utf8'));
    const isWrapper = !Array.isArray(raw) && Array.isArray(raw?.companies);
    const list: any[] = isWrapper ? raw.companies : raw;
    companiesBefore = list.length;
    const existing = new Set(list.map((it) => {
      const ats = String(it.ats || it.provider || it.type || '').toLowerCase();
      const slug = String(it.token || it.slug || it.board || it.id || '').toLowerCase();
      return `${ats}:${slug}`;
    }));

    const vcDiscoverCursorPath = path.resolve('state/vc-discover-cursor.json');
  const deadSlugsPath = path.resolve('state/dead-board-slugs.json');
  let vcCursorOffset = 0;
  try {
    vcCursorOffset = Number(JSON.parse(fs.readFileSync(vcDiscoverCursorPath, 'utf8')).offset || 0) || 0;
  } catch {}
  let deadSlugsMap: Record<string, number> = {};
  try {
    const parsedDead = JSON.parse(fs.readFileSync(deadSlugsPath, 'utf8'));
    if (parsedDead && typeof parsedDead === 'object') deadSlugsMap = parsedDead;
  } catch {}
  const nowMs = Date.now();
  const allUnseen = [...discoveredBoards.values()].filter((b) => {
    const k = `${b.ats}:${b.slug.toLowerCase()}`;
    if (existing.has(k)) return false;
    const deadTs = Number(deadSlugsMap[k] || 0);
    if (deadTs && nowMs - deadTs < 14 * 24 * 3600_000) return false;
    return true;
  });
  // Prioritize direct VC/HTML boards before old Simplify archive lists, then rotate cursor so every batch tests fresh boards.
  allUnseen.sort((a, b) => {
    const aIsSimplify = a.source.startsWith('simplify') ? 1 : 0;
    const bIsSimplify = b.source.startsWith('simplify') ? 1 : 0;
    return aIsSimplify - bIsSimplify;
  });
  const vcPart = allUnseen.filter((b) => !b.source.startsWith('simplify'));
  const simplifyPart = allUnseen.filter((b) => b.source.startsWith('simplify'));
  const probeBudget = 600;
  const simSliceBudget = Math.max(0, probeBudget - vcPart.length);
  const simStart = simplifyPart.length > 0 ? (vcCursorOffset % simplifyPart.length) : 0;
  const simPicked: typeof allUnseen = [];
  for (let i = 0; i < Math.min(simSliceBudget, simplifyPart.length); i++) {
    simPicked.push(simplifyPart[(simStart + i) % simplifyPart.length]);
  }
  const newCandidates = [...vcPart.slice(0, probeBudget), ...simPicked];
  try {
    fs.mkdirSync(path.dirname(vcDiscoverCursorPath), { recursive: true });
    fs.writeFileSync(vcDiscoverCursorPath, JSON.stringify({ offset: simplifyPart.length > 0 ? (simStart + simPicked.length) % simplifyPart.length : 0, unseenTotal: allUnseen.length, updatedAt: new Date().toISOString() }, null, 2));
  } catch {}
    let newlyDead = 0;
    for (let i = 0; i < newCandidates.length; i += 30) {
      const batch = newCandidates.slice(i, i + 30);
      const checked = await Promise.all(batch.map(async (b) => ({ b, ...(await checkBoardHasLiveJobs(b.ats, b.slug)) })));
      for (const { b, count, status } of checked) {
        if (count > 0) {
          verifiedNewBoards.push(b);
          if (addBoards) {
            list.push({ name: b.name, ats: b.ats, industry: 'tech', source: 'discovered', token: b.slug });
            existing.add(`${b.ats}:${b.slug.toLowerCase()}`);
          }
        } else if (b.ats !== 'workable' && (status === 404 || (status === 200 && count === 0))) {
          deadSlugsMap[`${b.ats}:${b.slug.toLowerCase()}`] = nowMs;
          newlyDead++;
        }
      }
    }
    if (newlyDead > 0) {
      try {
        fs.mkdirSync(path.dirname(deadSlugsPath), { recursive: true });
        fs.writeFileSync(deadSlugsPath, JSON.stringify(deadSlugsMap, null, 2));
      } catch {}
    }
    companiesAfter = list.length;
    if (addBoards && verifiedNewBoards.length > 0) {
      fs.writeFileSync(companiesPath, JSON.stringify(isWrapper ? { ...raw, companies: list } : list, null, 2));
    }

    // Pull live postings from newly verified fast-ATS boards right away!
    const toPull = verifiedNewBoards.slice(0, 220);
    for (let i = 0; i < toPull.length; i += 16) {
      const batch = toPull.slice(i, i + 16);
      const res = await Promise.all(batch.map((b) => fetchBoardPostings(b)));
      for (const arr of res) allJobs.push(...arr);
    }
  }

  // 6. Filter through single-source fit rules + semantic title gate + dedup
  const seenKeys = new Set<string>();
  const matched: Array<RawJob & { ats: string; priorityBonus: number }> = [];
  const rejected: Record<string, number> = {};
  for (const job of allJobs) {
    if (/integrationsandbox|partner\s*sandbox|api\s*sandbox/i.test(`${job.company} ${job.url}`)) {
      rejected.sandbox = (rejected.sandbox || 0) + 1;
      continue;
    }
    const unwrapped = unwrapDirectAtsApplicationUrl(job.url).trim();
    if (!isSupportedDirectAtsJobUrl(unwrapped)) {
      rejected.unsupported_ats = (rejected.unsupported_ats || 0) + 1;
      continue;
    }
    const key = canonicalKeyForUrl(unwrapped);
    if (seenKeys.has(key)) continue;
    const postedAgeMs = Date.parse(job.postedAt || '') || 0;
    if (postedAgeMs > 0 && (Date.now() - postedAgeMs) > 540 * 86400_000) {
      rejected.stale_over_540d = (rejected.stale_over_540d || 0) + 1;
      continue;
    }
    const fit = evaluateCandidateJobFit({
      company: job.company,
      title: job.title,
      location: job.location || (job.isRemote ? 'Remote' : ''),
      url: unwrapped,
      allowPlainRemote: true,
    });
    if (!fit.allowed) {
      const r = String(fit.reason || 'fit_rejected').split(':')[0] || 'fit_rejected';
      rejected[r] = (rejected[r] || 0) + 1;
      continue;
    }
    if (!fit.isIndia && !/\b(?:remote|anywhere|global|worldwide|india)\b/i.test(job.location || '')) {
      rejected.non_india_non_remote = (rejected.non_india_non_remote || 0) + 1;
      continue;
    }
    seenKeys.add(key);
    matched.push({ ...job, url: unwrapped, ats: inferAts(unwrapped), priorityBonus: fit.priorityBonus + 1800 });
  }

  // Semantic title gate (cached 256d SQLite embeddings / offline fallback)
  let semanticRejected = 0;
  if (matched.length > 0) {
    try {
      const verdicts = await classifyJobTitlesBatch(matched.map((m) => m.title), { offlineOnly: process.env.AUTOAPPLY_SEMANTIC_OFFLINE === '1' });
      const kept: typeof matched = [];
      for (let i = 0; i < matched.length; i++) {
        const m = matched[i];
        const v = verdicts[i];
        if (!m) continue;
        if (v && v.allowed === false) {
          semanticRejected++;
          continue;
        }
        kept.push(m);
      }
      matched.length = 0;
      matched.push(...kept);
    } catch {}
  }

  // 7. Insert cleanly into queue.sqlite (never resurrect terminal or duplicate rows)
  let dbInserted = 0;
  let dbSkippedExisting = 0;
  if (applyDb && fs.existsSync(dbPath) && matched.length > 0) {
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 15000; PRAGMA journal_mode = WAL;');
    try {
      const existingKeys = new Set<string>();
      const appliedCoTitles = new Set<string>();
      for (const row of db.prepare(`SELECT status, normalized_url, CASE WHEN json_valid(payload) THEN json_extract(payload,'$.company') ELSE '' END AS company, CASE WHEN json_valid(payload) THEN json_extract(payload,'$.title') ELSE '' END AS title FROM applications`).all() as any[]) {
        if (row.normalized_url) existingKeys.add(canonicalKeyForUrl(String(row.normalized_url)));
        if (row.status === 'applied' || row.status === 'submitted') {
          const co = String(row.company || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
          const ti = String(row.title || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
          if (co && ti) appliedCoTitles.add(`${co}|${ti}`);
        }
      }
      const candidateId = (() => {
        try {
          const c = JSON.parse(fs.readFileSync('state/autoapply/portal-review/candidate.json', 'utf8'));
          return crypto.createHash('sha256').update(String(c.personal?.email || '').trim().toLowerCase()).digest('hex').slice(0, 20);
        } catch {
          return '2e533f7f49798b955338';
        }
      })();
      const insertStmt = db.prepare(`INSERT OR IGNORE INTO applications (candidate_id, id, canonical_key, normalized_url, status, payload, owner, expires) VALUES (?, ?, ?, ?, 'queued', ?, NULL, NULL)`);
      const nowIso = new Date().toISOString();
      db.exec('BEGIN IMMEDIATE');
      for (const job of matched) {
        const k = canonicalKeyForUrl(job.url);
        const coTi = `${job.company.toLowerCase().replace(/[^a-z0-9]+/g, '')}|${job.title.toLowerCase().replace(/[^a-z0-9]+/g, '')}`;
        if (existingKeys.has(k) || (coTi.length > 3 && appliedCoTitles.has(coTi))) {
          dbSkippedExisting++;
          continue;
        }
        const id = `vc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
        const canonicalKey = `${job.ats}:${job.company.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40)}:${id}`;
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
          status: 'queued',
          retryCount: 0,
          postedAt: job.postedAt || nowIso,
          publishedAt: job.postedAt || nowIso,
          discoveredAt: nowIso,
          isHourlyFresh: true,
          is_hourly_fresh: 3,
          priorityBonus: job.priorityBonus,
        });
        const ch = Number(insertStmt.run(candidateId, id, canonicalKey, job.url, payload).changes || 0);
        if (ch > 0) {
          existingKeys.add(k);
          dbInserted++;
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

  const byAts: Record<string, number> = {};
  for (const m of matched) byAts[m.ats] = (byAts[m.ats] || 0) + 1;

  const summary = {
    generatedAt: new Date().toISOString(),
    considerStats,
    getroStats,
    htmlStats,
    simplifyStats,
    discoveredBoardsTotal: discoveredBoards.size,
    verifiedNewBoardsAdded: verifiedNewBoards.length,
    companiesBefore,
    companiesAfter,
    rawJobsCollected: allJobs.length,
    matchedCount: matched.length,
    matchedByAts: byAts,
    semanticRejected,
    dbInserted,
    dbSkippedExisting,
    topSamples: matched.slice(0, 15).map((m) => ({ ats: m.ats, source: m.source, company: m.company, title: m.title, location: m.location })),
  };
  fs.mkdirSync('out/harvest', { recursive: true });
  fs.writeFileSync('out/harvest/vc-portfolios-summary.json', JSON.stringify(summary, null, 2));
  return summary;
}

if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  runVcPortfolioHarvest({
    applyDb: args.includes('--apply-db'),
    addBoards: args.includes('--add-boards'),
  })
    .then((s) => console.log(JSON.stringify(s, null, 2)))
    .catch((err) => { console.error(err); process.exit(1); });
}
