import { employerPublishedAt, isEmployerHourlyFresh } from '../src/sources/realtime-ats-delta-fetcher.js';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalRequisition } from '../src/autoapply/identity.js';
import { createRequire } from 'node:module';
const _require = createRequire(import.meta.url);

export let backgroundHarvestPromise: Promise<void> | null = null;

/** Share replenishment across discovery and drain cycles without blocking lanes. */
export function requestFastAtsReplenishment(dbPath: string, lowMemory = false): Promise<void> {
  if (backgroundHarvestPromise) return backgroundHarvestPromise;
  backgroundHarvestPromise = Promise.resolve()
    .then(() => harvestFastAtsJobs(dbPath, lowMemory ? 40 : 120, { lowMemory, timeoutMs: 42_000 }))
    .then(() => {})
    .catch((err: any) => console.warn(`[ASYNC-HARVEST] Background harvest warning: ${err?.message || err}`))
    .finally(() => { backgroundHarvestPromise = null; });
  return backgroundHarvestPromise;
}

export interface CompanyEntry {
  name: string;
  ats: string;
  token?: string;
  slug?: string;
  lastIndiaAt?: string;
}

const EXCLUDED_COMPANIES_REGEX = /\b(prolific|prolificacademicltd|stripe)\b/i;

const STRICT_INDIA_LOC_REGEX = /\b(india|bengaluru|bangalore|hyderabad|pune|mumbai|gurgaon|gurugram|noida|chennai|delhi|kolkata|ahmedabad|karnataka|maharashtra|telangana|tamil nadu|haryana|andhra pradesh|visakhapatnam|vizag|kerala|kochi|cochin|trivandrum|thiruvananthapuram|jaipur|rajasthan|indore|madhya pradesh|chandigarh|punjab)\b/i;
const FOREIGN_LOC_REGEX = /\b(u\.?s\.?a?|remote\s*u\.?s\.?a?|u\.?s\.?a?\s*remote|united states|north america|canada|ontario|toronto|vancouver|uk\b|united kingdom|london|europe|emea|\beu\b|eu only|germany|berlin|france|paris|spain|madrid|poland|\bpl\b|warsaw|italy|milan|brazil|latam|latin america|south america|mexico|colombia|argentina|chile|peru|\bpe\b|lima|\bfr\b|saint ouen|nairobi|kenya|nigeria|south africa|australia|sydney|melbourne|new zealand|japan|tokyo|singapore|philippines|manila|vietnam|indonesia|malaysia|taiwan|korea|washington,?\s*d\.?c|nyc|new york|california|san francisco|sf bay|bay area|silicon valley|seattle|austin|boston|chicago|atlanta|texas|virginia|colorado|florida|ireland|dublin|israel|tel aviv)\b/i;

// BROADENED_FAST_ATS_TITLES_V2: match high-yield Ashby/Greenhouse/Lever early-career & SDE-II roles
const POSITIVE_ENGINEERING_REGEX = /\b(software|sde|swe|backend|back-end|frontend|front-end|full[- ]?stack|fullstack|founding engineer|product engineer|software development engineer|forward deployed|infrastructure engineer|analytics engineer|research engineer|data engineer|data platform|data scientist|data analyst|machine learning|ml engineer|ai engineer|ai solutions|solutions engineer|genai|llm|devops|sre|site reliability|platform engineer|cloud engineer|distributed systems|security engineer|application security|cybersecurity engineer|systems engineer|qa engineer|quality assurance|sdet|test engineer|automation engineer|android developer|ios developer|mobile developer|react developer|node\.?js|python developer|java developer|golang|c\+\+ developer|typescript|web developer|graduate engineer|graduate developer|technology apprentice|software intern|sde intern|engineering intern|associate engineer|associate software|associate data|junior software|junior developer|member of technical staff)\b/i;

const INELIGIBLE_ROLE_REGEX = /\b(senior|sr\.?|staff|principal|lead|manager|director|vp|head of|chief|distinguished|fellow|iii|iv|v\b|level [4-9]|lv\.?\s*[4-9]|sde\s*(?:iii|iv|3|4)|software\s+engineer\s*(?:iii|iv|3|4)|mts\s*[3-9]|ic\s*[4-9]|2nd engineer|3rd engineer|marine|carnival|cruise|ship|vessel|photographer|supervisor|deck|pool|floor|hospitality|chef|steward|nurse|clinical|medical|pharmacist|fire|life safety|hvac|plumbing|bim|revit|autocad|civil|structural|mechanical|electrical|cfd|egress|public relation|pr intern|hr\b|human resources|talent acquisition|recruiter|recruiting|sales|marketing|marketer|business development|account executive|customer success|customer support|bpo|finance|accountant|tax|audit|legal|counsel|compliance|procurement|supply chain|warehouse|logistics|driver|technician|electrician|mechanic|welder|machinist|inspector|architect|operations specialist|assistant|specialist|officer|advisor|investigator|growth hacker|problem solver)\b/i;

export function isStrictTechRole(title: string): boolean {
  if (INELIGIBLE_ROLE_REGEX.test(title)) return false;
  if (!POSITIVE_ENGINEERING_REGEX.test(title)) return false;
  return true;
}

export function isStrictIndiaLocation(location: string, title = ''): boolean {
  const combined = `${location} ${title}`;
  if (FOREIGN_LOC_REGEX.test(combined) && !STRICT_INDIA_LOC_REGEX.test(combined)) return false;
  if (STRICT_INDIA_LOC_REGEX.test(combined)) return true;
  if (/\b(worldwide|global|anywhere)\b/i.test(location)) return true;
  if (/^(remote|work from home|telecommute|virtual)$/i.test(location.trim())) return true;
  return false;
}

/** Usable employer breadth, rather than repeated jobs on one ATS tenant. */
export function countFastAtsEmployerBreadth(jobs: Iterable<{ jobUrl?: string; normalized_url?: string; company?: string; title?: string; location?: string }>): number {
  const tenants = new Set<string>();
  const companies = new Set<string>();
  for (const job of jobs) {
    if (!isStrictTechRole(job.title || '') || !isStrictIndiaLocation(job.location || '', job.title || '')) continue;
    const url = job.jobUrl || job.normalized_url || '';
    if (EXCLUDED_COMPANIES_REGEX.test(url) || EXCLUDED_COMPANIES_REGEX.test(job.company || '')) continue;
    const identity = canonicalRequisition(url);
    if (!identity || !['greenhouse', 'ashby', 'lever', 'smartrecruiters', 'workable', 'recruitee', 'breezy'].includes(identity.provider)) continue;
    const tenant = `${identity.provider}:${identity.tenant}`;
    tenants.add(tenant);
    companies.add(job.company?.trim().toLowerCase() || tenant);
  }
  return Math.min(tenants.size, companies.size);
}

async function fetchWithTimeout(url: string, timeoutMs = 4000): Promise<any | null> {
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        Accept: 'application/json',
      },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function fetchGreenhouseJobs(slug: string, companyName: string, timeoutMs = 4000): Promise<Array<{ title: string; url: string; location: string; publishedAt?: string }>> {
  const data = await fetchWithTimeout(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs`, timeoutMs);
  if (!data?.jobs || !Array.isArray(data.jobs)) return [];
  const results = [];
  for (const j of data.jobs) {
    const loc = j.location?.name || '';
    if (j.title && j.absolute_url) {
      results.push({
        title: String(j.title).trim(),
        url: String(j.absolute_url).trim(),
        location: loc.trim(),
        publishedAt: employerPublishedAt(j),
      });
    }
  }
  return results;
}

export async function fetchAshbyJobs(slug: string, companyName: string, timeoutMs = 4000): Promise<Array<{ title: string; url: string; location: string; publishedAt?: string }>> {
  const data = await fetchWithTimeout(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}`, timeoutMs);
  if (!data?.jobs || !Array.isArray(data.jobs)) return [];
  const results = [];
  for (const j of data.jobs) {
    const locParts = [j.location || ''];
    if (Array.isArray(j.secondaryLocations)) {
      locParts.push(...j.secondaryLocations.map((s: any) => s.location || ''));
    }
    const loc = locParts.filter(Boolean).join(', ');
    if (j.title && j.jobUrl) {
      results.push({
        title: String(j.title).trim(),
        url: String(j.jobUrl).trim(),
        location: loc.trim(),
        publishedAt: employerPublishedAt(j),
      });
    }
  }
  return results;
}

export async function fetchLeverJobs(slug: string, companyName: string, timeoutMs = 4000): Promise<Array<{ title: string; url: string; location: string; publishedAt?: string }>> {
  const data = await fetchWithTimeout(`https://api.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json`, timeoutMs);
  if (!data || !Array.isArray(data)) return [];
  const results = [];
  for (const j of data) {
    const loc = j.categories?.location || '';
    const applyUrl = j.applyUrl || (j.hostedUrl ? `${j.hostedUrl}/apply` : '');
    if (j.text && applyUrl) {
      results.push({
        title: String(j.text).trim(),
        url: applyUrl.trim(),
        location: loc.trim(),
        publishedAt: employerPublishedAt(j),
      });
    }
  }
  return results;
}

export async function fetchSmartRecruitersJobs(slug: string, companyName: string, timeoutMs = 4000): Promise<Array<{ title: string; url: string; location: string; publishedAt?: string }>> {
  const data = await fetchWithTimeout(`https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(slug)}/postings?limit=100`, timeoutMs);
  if (!data?.content || !Array.isArray(data.content)) return [];
  const results = [];
  for (const p of data.content) {
    if (p.name && p.id) {
      const loc = p.location?.fullLocation || [p.location?.city, p.location?.region, p.location?.country].filter(Boolean).join(', ') + (p.location?.remote ? ' (Remote)' : '');
      results.push({
        title: String(p.name).trim(),
        url: `https://jobs.smartrecruiters.com/${slug}/${p.id}`,
        location: loc.trim(),
        publishedAt: p.releasedDate,
      });
    }
  }
  return results;
}

export async function fetchWorkableJobs(slug: string, companyName: string, timeoutMs = 4000): Promise<Array<{ title: string; url: string; location: string; publishedAt?: string }>> {
  const data = await fetchWithTimeout(`https://apply.workable.com/api/v3/accounts/${encodeURIComponent(slug)}/jobs`, timeoutMs);
  if (!data?.results || !Array.isArray(data.results)) return [];
  const results = [];
  for (const j of data.results) {
    const locParts = [j.location?.country || '', j.location?.city || ''];
    if (j.location?.telecommuting) locParts.push('Remote');
    const loc = locParts.filter(Boolean).join(', ');
    const url = j.shortcode ? `https://apply.workable.com/j/${j.shortcode}` : (j.url || '');
    if (j.title && url) {
      results.push({
        title: String(j.title).trim(),
        url: url.trim(),
        location: loc.trim(),
        publishedAt: employerPublishedAt(j),
      });
    }
  }
  return results;
}

export async function fetchRecruiteeJobs(slug: string, companyName: string, timeoutMs = 4000): Promise<Array<{ title: string; url: string; location: string; publishedAt?: string }>> {
  const data = await fetchWithTimeout(`https://${encodeURIComponent(slug)}.recruitee.com/api/offers/`, timeoutMs);
  if (!data?.offers || !Array.isArray(data.offers)) return [];
  const results = [];
  for (const o of data.offers) {
    if (o.title && o.id) {
      const loc = o.location || [o.city, o.country].filter(Boolean).join(', ') + (o.remote ? ' (Remote)' : '');
      results.push({
        title: String(o.title).trim(),
        url: o.careers_url || `https://${slug}.recruitee.com/o/${o.slug || o.id}`,
        location: loc.trim(),
        publishedAt: o.published_at || o.created_at,
      });
    }
  }
  return results;
}

export async function fetchBreezyJobs(slug: string, companyName: string, timeoutMs = 4000): Promise<Array<{ title: string; url: string; location: string; publishedAt?: string }>> {
  const data = await fetchWithTimeout(`https://${encodeURIComponent(slug)}.breezy.hr/json`, timeoutMs);
  if (!Array.isArray(data)) return [];
  const results = [];
  for (const p of data) {
    if (p.name && (p.id || p.friendly_id)) {
      const loc = p.location?.name || [p.location?.city, p.location?.country?.name].filter(Boolean).join(', ') + (p.location?.is_remote ? ' (Remote)' : '');
      results.push({
        title: String(p.name).trim(),
        url: p.url || `https://${slug}.breezy.hr/p/${p.friendly_id || p.id}`,
        location: loc.trim(),
        publishedAt: p.published_date,
      });
    }
  }
  return results;
}

/** Interleave an array of company entries evenly across ATS platforms to maximize variety per batch */
function interleaveCompaniesByAts(companies: CompanyEntry[]): CompanyEntry[] {
  const byAts: Record<string, CompanyEntry[]> = {};
  for (const c of companies) {
    const ats = c.ats.toLowerCase();
    byAts[ats] ||= [];
    byAts[ats]!.push(c);
  }
  const keys = Object.keys(byAts);
  const maxLen = Math.max(...keys.map(k => byAts[k]!.length), 0);
  const result: CompanyEntry[] = [];
  for (let i = 0; i < maxLen; i++) {
    for (const k of keys) {
      const entry = byAts[k]![i];
      if (entry) result.push(entry);
    }
  }
  return result;
}

export async function harvestFastAtsJobs(
  dbPath = 'state/autoapply/portal-review/queue.sqlite',
  targetFreshCount = 120,
  options: { lowMemory?: boolean; maxBoards?: number; batchSize?: number; timeoutMs?: number } = {}
): Promise<number> {
  console.log(`[HARVEST] Starting Strict Fast-ATS Harvest target >= ${targetFreshCount} fresh jobs...`);
  const raw = fs.readFileSync('companies.json', 'utf8');
  const allCompanies: CompanyEntry[] = JSON.parse(raw);

  const eligibleCompaniesRaw = allCompanies.filter((c) => {
    const ats = (c.ats || '').toLowerCase();
    const token = (c.token || (c as any).slug || '').trim();
    if (!token) return false;
    if (!['greenhouse', 'ashby', 'lever', 'smartrecruiters', 'workable', 'recruitee', 'breezy'].includes(ats)) return false;
    if (options.lowMemory && !['greenhouse', 'ashby', 'lever', 'smartrecruiters', 'workable'].includes(ats)) return false;
    const name = (c.name || '').trim();
    if (EXCLUDED_COMPANIES_REGEX.test(name) || EXCLUDED_COMPANIES_REGEX.test(token)) return false;
    return true;
  });

  if (eligibleCompaniesRaw.length === 0) return 0;

  // HOT_INDIA_DUAL_CURSOR_V2: always sweep ALL hot India boards first + 60 discovery frontier boards & auto-promote hits
  const withIndia = interleaveCompaniesByAts(eligibleCompaniesRaw.filter(c => c.lastIndiaAt));
  const withoutIndia = interleaveCompaniesByAts(eligibleCompaniesRaw.filter(c => !c.lastIndiaAt));
  const eligibleCompanies = [...withIndia, ...withoutIndia];

  const cursorFile = path.resolve('state/autoapply/portal-review/harvest-cursor.json');
  let currentOffset = 0;
  let discoveryOffset = 0;
  try {
    if (fs.existsSync(cursorFile)) {
      const parsed = JSON.parse(fs.readFileSync(cursorFile, 'utf8'));
      if (typeof parsed?.nextOffset === 'number') currentOffset = parsed.nextOffset;
      if (typeof parsed?.discoveryOffset === 'number') discoveryOffset = parsed.discoveryOffset;
    }
  } catch {}

  if (!Number.isInteger(discoveryOffset) || discoveryOffset < 0 || discoveryOffset >= Math.max(1, withoutIndia.length)) discoveryOffset = 0;
  const deadline = Date.now() + Math.min(options.timeoutMs || 42_000, 45_000);
  const maxTotal = options.maxBoards || (options.lowMemory ? 150 : 220);
  const hotBudget = Math.min(withIndia.length, maxTotal);
  const discBudget = Math.min(withoutIndia.length, Math.max(40, maxTotal - hotBudget));
  const slicedBoards: CompanyEntry[] = [];
  for (let i = 0; i < hotBudget; i++) slicedBoards.push(withIndia[i]!);
  for (let i = 0; i < discBudget; i++) slicedBoards.push(withoutIndia[(discoveryOffset + i) % withoutIndia.length]!);
  let promotedIndiaBoards = 0;

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 15000;');

  let candidateId = '2e533f7f49798b955338';
  try {
    const candRow: any = db.prepare("SELECT value FROM metadata WHERE key='candidate'").get();
    if (candRow?.value) candidateId = candRow.value;
  } catch {}

  const checkStmt = db.prepare('SELECT id, status FROM applications WHERE canonical_key = ? OR normalized_url = ? LIMIT 1');
  const insertStmt = db.prepare(`
    INSERT INTO applications (candidate_id, id, canonical_key, normalized_url, status, payload)
    VALUES (?, ?, ?, ?, 'queued', ?)
  `);

  let insertedCount = 0;
  let companiesPolled = 0;
  const BATCH_SIZE = Math.min(35, Math.max(20, options.batchSize || 25));

  try {
    for (let i = 0; i < slicedBoards.length && insertedCount < targetFreshCount && Date.now() < deadline; i += BATCH_SIZE) {
      const batch = slicedBoards.slice(i, i + BATCH_SIZE);
      companiesPolled += batch.length;

      const remainingTimeMs = Math.max(1000, deadline - Date.now());
      const perBoardTimeout = Math.min(4000, remainingTimeMs);

      const batchResults = await Promise.all(
        batch.map(async (company) => {
          const slug = (company.token || (company as any).slug || '').trim();
          const ats = company.ats.toLowerCase();
          try {
            if (ats === 'greenhouse') return { company, jobs: await fetchGreenhouseJobs(slug, company.name, perBoardTimeout) };
            if (ats === 'ashby') return { company, jobs: await fetchAshbyJobs(slug, company.name, perBoardTimeout) };
            if (ats === 'lever') return { company, jobs: await fetchLeverJobs(slug, company.name, perBoardTimeout) };
            if (ats === 'smartrecruiters') return { company, jobs: await fetchSmartRecruitersJobs(slug, company.name, perBoardTimeout) };
            if (ats === 'workable') return { company, jobs: await fetchWorkableJobs(slug, company.name, perBoardTimeout) };
            if (ats === 'recruitee') return { company, jobs: await fetchRecruiteeJobs(slug, company.name, perBoardTimeout) };
            if (ats === 'breezy') return { company, jobs: await fetchBreezyJobs(slug, company.name, perBoardTimeout) };
          } catch {
            return { company, jobs: [] };
          }
          return { company, jobs: [] };
        })
      );

      for (const res of batchResults) {
        if (!res.jobs || res.jobs.length === 0) continue;

        for (const job of res.jobs) {
          if (insertedCount >= targetFreshCount) break;

          // Exclude prolific and stripe
          if (EXCLUDED_COMPANIES_REGEX.test(job.url) || EXCLUDED_COMPANIES_REGEX.test(res.company.name) || EXCLUDED_COMPANIES_REGEX.test(job.title)) continue;

          // 1. Strict Role Filter
          if (!isStrictTechRole(job.title)) continue;

          // 2. Strict Location Filter
          if (!isStrictIndiaLocation(job.location, job.title)) continue;

          // 3. Normalization & Canonical Key
          const canon = canonicalRequisition(job.url);
          const canonKey = canon?.key || `${res.company.ats}:${res.company.name}:${job.title}`;
          const normUrl = job.url;

          // 4. Duplicate Check in SQLite
          try {
            const existing: any = checkStmt.get(canonKey, normUrl);
            if (existing) continue;
          } catch {
            continue;
          }

          // 5. Generate fresh Job ID & Payload
          const randId = `autoaply_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          const nowIso = new Date().toISOString();
          const providerKey = canon?.provider || res.company.ats.toLowerCase();
          const payloadObj = {
            canonicalKey: canonKey,
            id: randId,
            externalJobId: canon?.jobId || randId,
            title: job.title,
            company: res.company.name,
            jobUrl: job.url,
            jobBoard: 'direct_ats',
            location: job.location || 'India (Remote / Hybrid)',
            publishedAt: job.publishedAt,
            postedAt: job.publishedAt,
            discoveredAt: nowIso,
            status: 'queued',
            error: null,
            retryCount: 0,
            retry_count: 0,
            reasonCode: null,
            is_hourly_fresh: true,
            isHourlyFresh: true,
            priorityBonus: 20000,
            priorityScore: 20000,
            provider: providerKey,
          };

          // AUTO_PROMOTE_INDIA_BOARDS_V2
          if (!res.company.lastIndiaAt) {
            res.company.lastIndiaAt = nowIso;
            promotedIndiaBoards++;
          }
          try {
            insertStmt.run(candidateId, randId, canonKey, normUrl, JSON.stringify(payloadObj));
            insertedCount++;
            console.log(`[HARVEST +${insertedCount}] Ingested: ${res.company.name} (${providerKey}) - "${job.title}" [${job.location}]`);
          } catch {}
        }
      }
    }
  } finally {
    db.close();
  }

  if (promotedIndiaBoards > 0 && process.env.NODE_ENV !== 'test') {
    try {
      fs.writeFileSync('companies.json', JSON.stringify(allCompanies, null, 2), 'utf8');
      console.log(`[HARVEST] Auto-promoted ${promotedIndiaBoards} newly active India board(s) in companies.json!`);
    } catch {}
  }
  const nextDiscoveryOffset = withoutIndia.length > 0 ? (discoveryOffset + Math.max(0, companiesPolled - hotBudget)) % withoutIndia.length : 0;
  const nextOffset = (currentOffset + companiesPolled) % eligibleCompanies.length;
  try {
    fs.mkdirSync(path.dirname(cursorFile), { recursive: true });
    fs.writeFileSync(cursorFile, JSON.stringify({ nextOffset, discoveryOffset: nextDiscoveryOffset, lastRunAt: new Date().toISOString() }, null, 2), 'utf8');
  } catch {}
  try {
    const summaryPath = path.resolve('scripts/sync-summary.mjs');
    if (fs.existsSync(summaryPath)) {
      const { syncQueueSummaryFromDb } = _require(summaryPath);
      syncQueueSummaryFromDb();
    }
  } catch {}

  console.log(`[HARVEST COMPLETED] Polled ${companiesPolled} companies (offset ${currentOffset} -> ${nextOffset}), successfully inserted ${insertedCount} fresh open fast-ATS jobs!`);
  return insertedCount;
}

if (process.argv[1]?.endsWith('harvest-fast-ats-jobs.ts') || process.argv[1]?.endsWith('harvest-fast-ats-jobs.js')) {
  harvestFastAtsJobs()
    .then((n) => {
      console.log(`Exiting harvest script with count: ${n}`);
      process.exit(0);
    })
    .catch((err) => {
      console.error('[HARVEST ERROR]', err);
      process.exit(1);
    });
}
