/**
 * Harvest global/remote software jobs and discover new verified live ATS boards from:
 *   - WeWorkRemotely Programming RSS
 *   - Jobicy Engineering JSON API
 *   - Remotive Software-Dev JSON API
 *   - Himalayas Cursor-Paginated JSON API
 *   - WorkingNomads Exposed JSON API
 *
 * Pure HTTP (zero browser, zero paid proxies) -> direct ATS URLs + board slug probing ->
 * strict evaluateCandidateJobFit() -> cached semantic title gate -> queue.sqlite.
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

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0.0.0';
const ISOLATED = new Set(['stripe', 'avoca', 'ssctech', 'paypal', 'agency', 'invisible']);

interface RawItem { source: string; company: string; title: string; location: string; url: string; postedAt: string }

function slugifyCompany(name: string): string {
  return String(name || '')
    .toLowerCase()
    .replace(/\b(?:inc|llc|ltd|pvt|private|limited|corp|corporation|technologies|labs|software)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, '')
    .trim();
}

function inferAts(url: string): string {
  if (/greenhouse\.io/i.test(url)) return 'greenhouse';
  if (/ashbyhq\.com/i.test(url)) return 'ashby';
  if (/lever\.co/i.test(url)) return 'lever';
  if (/smartrecruiters\.com/i.test(url)) return 'smartrecruiters';
  if (/workable\.com/i.test(url)) return 'workable';
  return 'other';
}

function canonicalKey(rawUrl: string): string {
  const s = String(rawUrl || '').trim();
  const gh = s.match(/(?:greenhouse\.io\/[^/]+\/jobs\/|[?&](?:token|gh_jid)=)(\d{5,})/i);
  if (gh && /greenhouse\.io/i.test(s)) return `gh:${gh[1]}`;
  const ash = s.match(/ashbyhq\.com\/([^/]+)\/([0-9a-f-]{36})/i);
  if (ash) return `ashby:${ash[1].toLowerCase()}:${ash[2].toLowerCase()}`;
  const lev = s.match(/lever\.co\/([^/]+)\/([0-9a-f-]{36})/i);
  if (lev) return `lever:${lev[1].toLowerCase()}:${lev[2].toLowerCase()}`;
  return s.replace(/\/+$/, '').toLowerCase();
}

async function probeBoard(ats: 'greenhouse' | 'ashby' | 'lever', slug: string): Promise<number> {
  const url = ats === 'greenhouse'
    ? `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=false`
    : ats === 'ashby'
      ? `https://api.ashbyhq.com/posting-api/job-board/${slug}`
      : `https://api.lever.co/v0/postings/${slug}?mode=json&limit=5`;
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(4000) });
    if (!r.ok) return 0;
    const d: any = await r.json().catch(() => null);
    if (Array.isArray(d)) return d.length;
    if (Array.isArray(d?.jobs)) return d.jobs.length;
    return 0;
  } catch { return 0; }
}

async function fetchBoardPostings(ats: 'greenhouse' | 'ashby' | 'lever', slug: string, company: string): Promise<RawItem[]> {
  try {
    if (ats === 'greenhouse') {
      const r = await fetch(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=false`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(6000) });
      if (!r.ok) return [];
      const d: any = await r.json().catch(() => null);
      return (d?.jobs || []).map((j: any) => ({
        source: `remote_feed:gh:${slug}`, company, title: String(j.title || ''), location: String(j.location?.name || ''),
        url: j.id ? `https://boards${/\.eu\.greenhouse\.io/i.test(String(j.absolute_url || '')) ? '.eu' : ''}.greenhouse.io/${slug}/jobs/${j.id}` : String(j.absolute_url || ''),
        postedAt: String(j.updated_at || ''),
      }));
    }
    if (ats === 'ashby') {
      const r = await fetch(`https://api.ashbyhq.com/posting-api/job-board/${slug}`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(6000) });
      if (!r.ok) return [];
      const d: any = await r.json().catch(() => null);
      return (d?.jobs || []).map((j: any) => ({
        source: `remote_feed:ashby:${slug}`, company, title: String(j.title || ''),
        location: String(j.location || j.locationName || ''),
        url: String(j.jobUrl || j.applyUrl || ''), postedAt: String(j.publishedAt || ''),
      }));
    }
    const r = await fetch(`https://api.lever.co/v0/postings/${slug}?mode=json`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(6000) });
    if (!r.ok) return [];
    const d: any = await r.json().catch(() => null);
    return (Array.isArray(d) ? d : []).map((j: any) => ({
      source: `remote_feed:lever:${slug}`, company, title: String(j.text || ''),
      location: String(j.categories?.location || ''), url: String(j.hostedUrl || j.applyUrl || ''),
      postedAt: j.createdAt ? new Date(j.createdAt).toISOString() : '',
    }));
  } catch { return []; }
}

export async function runRemoteFeedsHarvest({ applyDb = false, addBoards = false, dbPath = 'state/autoapply/portal-review/queue.sqlite', companiesPath = 'companies.json' } = {}) {
  const companyMap = new Map<string, string>();
  const directItems: RawItem[] = [];
  const feedCounts: Record<string, number> = {};
  const addCo = (co: string) => {
    const clean = String(co || '').trim();
    const slug = slugifyCompany(clean);
    if (slug.length >= 3 && !ISOLATED.has(slug) && !companyMap.has(slug)) companyMap.set(slug, clean);
  };

  // 1. WeWorkRemotely RSS
  try {
    const txt = await (await fetch('https://weworkremotely.com/categories/remote-programming-jobs.rss', { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(8000) })).text();
    const matches = txt.match(/<title>(?:<!\[CDATA\[)?([^<\]]+)(?:\]\]>)?<\/title>/g) || [];
    for (const m of matches) {
      const inner = m.replace(/^<title>(?:<!\[CDATA\[)?|(?:\]\]>)?<\/title>$/g, '').trim();
      if (!inner || /^We Work Remotely:/i.test(inner)) continue;
      if (inner.includes(':')) addCo(inner.split(':')[0] || '');
    }
    const links = txt.match(/https?:\/\/(?:job-boards|boards|jobs)\.(?:eu\.)?(?:greenhouse\.io|ashbyhq\.com|lever\.co)\/[a-zA-Z0-9._/-]+/gi) || [];
    for (const u of [...new Set(links)]) directItems.push({ source: 'wwr', company: '', title: '', location: 'Remote', url: u, postedAt: '' });
    feedCounts.wwr = matches.length;
  } catch {}

  // 2. Jobicy Engineering
  try {
    const d: any = await (await fetch('https://jobicy.com/api/v2/remote-jobs?count=50&industry=engineering', { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(8000) })).json();
    for (const j of d?.jobs || []) addCo(j.companyName || '');
    feedCounts.jobicy = (d?.jobs || []).length;
  } catch {}

  // 3. Remotive Software-Dev
  try {
    const d: any = await (await fetch('https://remotive.com/api/remote-jobs?category=software-dev', { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(8000) })).json();
    for (const j of d?.jobs || []) addCo(j.company_name || '');
    feedCounts.remotive = (d?.jobs || []).length;
  } catch {}

  // 4. Himalayas (2 cursor pages)
  try {
    let cursor = '';
    let tot = 0;
    for (let p = 0; p < 2; p++) {
      const url = `https://himalayas.app/jobs/api?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const d: any = await (await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(8000) })).json();
      for (const j of d?.jobs || []) { addCo(j.companyName || ''); tot++; }
      cursor = String(d?.nextCursor || '');
      if (!cursor) break;
    }
    feedCounts.himalayas = tot;
  } catch {}

  // 5. WorkingNomads
  try {
    const d: any = await (await fetch('https://www.workingnomads.com/api/exposed_jobs/', { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(8000) })).json();
    for (const j of Array.isArray(d) ? d : []) addCo(j.company_name || '');
    feedCounts.workingnomads = Array.isArray(d) ? d.length : 0;
  } catch {}

  // Probe NEW boards from discovered remote companies
  const rawCo = JSON.parse(fs.readFileSync(companiesPath, 'utf8'));
  const isWrap = !Array.isArray(rawCo) && Array.isArray(rawCo.companies);
  const list: any[] = isWrap ? rawCo.companies : rawCo;
  const existing = new Set(list.map((c) => `${String(c.ats || c.provider || '').toLowerCase()}:${String(c.token || c.slug || '').toLowerCase()}`));
  const toProbe: Array<{ ats: 'greenhouse' | 'ashby' | 'lever'; slug: string; company: string }> = [];
  for (const [slug, company] of companyMap) {
    for (const ats of ['greenhouse', 'ashby', 'lever'] as const) {
      if (!existing.has(`${ats}:${slug}`)) toProbe.push({ ats, slug, company });
    }
  }
  const verified: Array<{ ats: 'greenhouse' | 'ashby' | 'lever'; slug: string; company: string; jobs: number }> = [];
  for (let i = 0; i < Math.min(toProbe.length, 240); i += 24) {
    const batch = toProbe.slice(i, i + 24);
    const res = await Promise.all(batch.map(async (b) => ({ ...b, jobs: await probeBoard(b.ats, b.slug) })));
    for (const r of res) if (r.jobs > 0) verified.push(r);
  }
  const before = list.length;
  if (addBoards && verified.length) {
    for (const v of verified) {
      const k = `${v.ats}:${v.slug}`;
      if (existing.has(k)) continue;
      existing.add(k);
      list.push({ name: v.company, ats: v.ats, industry: 'tech', source: 'discovered', token: v.slug });
    }
    fs.writeFileSync(companiesPath, JSON.stringify(isWrap ? { ...rawCo, companies: list } : list, null, 2));
  }

  // Pull postings from newly verified boards
  const rawPostings: RawItem[] = [];
  for (let i = 0; i < verified.length; i += 12) {
    const batch = verified.slice(i, i + 12);
    const arrs = await Promise.all(batch.map((v) => fetchBoardPostings(v.ats, v.slug, v.company)));
    for (const a of arrs) rawPostings.push(...a);
  }

  const seen = new Set<string>();
  const matched: Array<RawItem & { ats: string; priorityBonus: number }> = [];
  for (const item of rawPostings) {
    const u = unwrapDirectAtsApplicationUrl(item.url).trim();
    if (!isSupportedDirectAtsJobUrl(u)) continue;
    const k = canonicalKey(u);
    if (seen.has(k)) continue;
    const fit = evaluateCandidateJobFit({ company: item.company, title: item.title, location: item.location, url: u, allowPlainRemote: true });
    if (!fit.allowed) continue;
    if (!fit.isIndia && !/\b(?:remote|anywhere|global|worldwide|india)\b/i.test(item.location || '')) continue;
    seen.add(k);
    matched.push({ ...item, url: u, ats: inferAts(u), priorityBonus: fit.priorityBonus + 1200 });
  }

  if (matched.length > 0) {
    try {
      const v = await classifyJobTitlesBatch(matched.map((m) => m.title), { offlineOnly: true });
      const kept = matched.filter((_, idx) => !(v[idx] && v[idx].allowed === false));
      matched.length = 0;
      matched.push(...kept);
    } catch {}
  }

  let dbInserted = 0;
  if (applyDb && fs.existsSync(dbPath) && matched.length > 0) {
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 10000; PRAGMA journal_mode = WAL;');
    try {
      const exUrls = new Set<string>();
      for (const r of db.prepare('SELECT normalized_url FROM applications').all() as any[]) {
        if (r.normalized_url) exUrls.add(canonicalKey(String(r.normalized_url)));
      }
      const cid = (() => {
        try {
          const c = JSON.parse(fs.readFileSync('state/autoapply/portal-review/candidate.json', 'utf8'));
          return crypto.createHash('sha256').update(String(c.personal?.email || '').trim().toLowerCase()).digest('hex').slice(0, 20);
        } catch { return '2e533f7f49798b955338'; }
      })();
      const ins = db.prepare(`INSERT OR IGNORE INTO applications (candidate_id, id, canonical_key, normalized_url, status, payload, owner, expires) VALUES (?, ?, ?, ?, 'queued', ?, NULL, NULL)`);
      const nowIso = new Date().toISOString();
      db.exec('BEGIN IMMEDIATE');
      for (const job of matched) {
        const k = canonicalKey(job.url);
        if (exUrls.has(k)) continue;
        const id = `rf_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
        const ck = `${job.ats}:${slugifyCompany(job.company).slice(0, 32)}:${id}`;
        const payload = JSON.stringify({
          id, canonicalKey: ck, url: job.url, jobUrl: job.url, company: job.company, title: job.title,
          location: job.location || 'Remote', ats: job.ats, jobBoard: job.ats, provider: job.ats, source: job.source,
          status: 'queued', retryCount: 0, postedAt: job.postedAt || nowIso, publishedAt: job.postedAt || nowIso,
          discoveredAt: nowIso, isHourlyFresh: true, is_hourly_fresh: 3, priorityBonus: job.priorityBonus,
        });
        if (Number(ins.run(cid, id, ck, job.url, payload).changes || 0) > 0) {
          exUrls.add(k);
          dbInserted++;
        }
      }
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch {}; throw e; }
    finally { db.close(); }
  }

  const summary = {
    feedCounts,
    uniqueCompanies: companyMap.size,
    probed: Math.min(toProbe.length, 240),
    verifiedNewBoardsAdded: verified.length,
    companiesBefore: before,
    companiesAfter: list.length,
    rawPostings: rawPostings.length,
    matchedCount: matched.length,
    dbInserted,
    samples: matched.slice(0, 10).map((m) => ({ ats: m.ats, company: m.company, title: m.title, location: m.location })),
  };
  fs.mkdirSync('out/harvest', { recursive: true });
  fs.writeFileSync('out/harvest/remote-feeds-summary.json', JSON.stringify(summary, null, 2));
  return summary;
}

if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  runRemoteFeedsHarvest({ applyDb: args.includes('--apply-db'), addBoards: args.includes('--add-boards') })
    .then((s) => console.log(JSON.stringify(s, null, 2)))
    .catch((e) => { console.error(e); process.exit(1); });
}
