import { employerPublishedAt, isEmployerHourlyFresh } from '../src/sources/realtime-ats-delta-fetcher.js';
import { list as listSmartRecruiters } from '../src/fetchers/smartrecruiters.js';
import { list as listRecruitee } from '../src/fetchers/recruitee.js';
import { list as listBreezy } from '../src/fetchers/breezy.js';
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
    .then(() => harvestFastAtsJobs(dbPath, lowMemory ? 12 : 120, { lowMemory }))
    .then(() => {})
    .catch((err: any) => console.warn(`[ASYNC-HARVEST] Background harvest warning: ${err?.message || err}`))
    .finally(() => { backgroundHarvestPromise = null; });
  return backgroundHarvestPromise;
}

interface CompanyEntry {
  name: string;
  ats: string;
  token?: string;
  slug?: string;
}

const STRICT_INDIA_LOC_REGEX = /\b(india|bengaluru|bangalore|hyderabad|pune|mumbai|gurgaon|gurugram|noida|chennai|delhi|kolkata|ahmedabad|karnataka|maharashtra|telangana|tamil nadu|haryana)\b/i;
const FOREIGN_LOC_REGEX = /\b(u\.?s\.?a?|remote\s*u\.?s\.?a?|u\.?s\.?a?\s*remote|united states|north america|canada|ontario|toronto|vancouver|uk\b|united kingdom|london|europe|emea|\beu\b|eu only|germany|berlin|france|paris|spain|madrid|poland|\bpl\b|warsaw|italy|milan|brazil|latam|latin america|south america|mexico|colombia|argentina|chile|peru|\bpe\b|lima|\bfr\b|saint ouen|nairobi|kenya|nigeria|south africa|australia|sydney|melbourne|new zealand|japan|tokyo|singapore|philippines|manila|vietnam|indonesia|malaysia|taiwan|korea|washington,?\s*d\.?c|nyc|new york|california|san francisco|sf bay|bay area|silicon valley|seattle|austin|boston|chicago|atlanta|texas|virginia|colorado|florida|ireland|dublin|israel|tel aviv)\b/i;

const POSITIVE_ENGINEERING_REGEX = /\b(software|sde|swe|backend|back-end|frontend|front-end|full[- ]?stack|fullstack|data engineer|data scientist|data analyst|machine learning|ml engineer|ai engineer|ai solutions|solutions engineer|genai|llm|devops|sre|site reliability|platform engineer|cloud engineer|application security|cybersecurity engineer|systems engineer|android developer|ios developer|mobile developer|react developer|node\.?js|python developer|java developer|golang|c\+\+ developer|typescript|web developer|graduate engineer|technology apprentice|software intern|sde intern|engineering intern|associate software|associate data|junior software|junior developer|member of technical staff)\b/i;

const INELIGIBLE_ROLE_REGEX = /\b(senior|sr\.?|staff|principal|lead|manager|director|vp|head of|chief|distinguished|fellow|iii|iv|v\b|level [3-9]|lv\.?\s*[3-9]|2nd engineer|3rd engineer|marine|carnival|cruise|ship|vessel|photographer|supervisor|deck|pool|floor|hospitality|chef|steward|nurse|clinical|medical|pharmacist|fire|life safety|hvac|plumbing|bim|revit|autocad|civil|structural|mechanical|electrical|cfd|egress|public relation|pr intern|hr\b|human resources|talent acquisition|recruiter|recruiting|sales|marketing|marketer|business development|account executive|customer success|customer support|bpo|finance|accountant|tax|audit|legal|counsel|compliance|procurement|supply chain|warehouse|logistics|driver|technician|electrician|mechanic|welder|machinist|inspector|architect|operations specialist|assistant|specialist|officer|advisor|investigator|growth hacker|problem solver)\b/i;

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
    const identity = canonicalRequisition(job.jobUrl || job.normalized_url || '');
    if (!identity || !['greenhouse', 'ashby', 'lever', 'workable', 'recruitee', 'breezy'].includes(identity.provider)) continue;
    const tenant = `${identity.provider}:${identity.tenant}`;
    tenants.add(tenant);
    companies.add(job.company?.trim().toLowerCase() || tenant);
  }
  return Math.min(tenants.size, companies.size);
}

async function fetchWithTimeout(url: string, timeoutMs = 4500): Promise<any | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        Accept: 'application/json',
      },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchGreenhouseJobs(slug: string, companyName: string, timeoutMs = 4500): Promise<Array<{ title: string; url: string; location: string; publishedAt?: string }>> {
  const data = await fetchWithTimeout(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs`, timeoutMs);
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

export async function fetchAshbyJobs(slug: string, companyName: string, timeoutMs = 4500): Promise<Array<{ title: string; url: string; location: string; publishedAt?: string }>> {
  const data = await fetchWithTimeout(`https://api.ashbyhq.com/posting-api/job-board/${slug}`, timeoutMs);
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

export async function fetchLeverJobs(slug: string, companyName: string, timeoutMs = 4500): Promise<Array<{ title: string; url: string; location: string; publishedAt?: string }>> {
  const data = await fetchWithTimeout(`https://api.lever.co/v0/postings/${slug}?mode=json`, timeoutMs);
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

export async function fetchWorkableJobs(slug: string, companyName: string, timeoutMs = 4500): Promise<Array<{ title: string; url: string; location: string; publishedAt?: string }>> {
  const data = await fetchWithTimeout(`https://apply.workable.com/api/v3/accounts/${slug}/jobs`, timeoutMs);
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

export async function harvestFastAtsJobs(
  dbPath = 'state/autoapply/portal-review/queue.sqlite',
  targetFreshCount = 120,
  options: { lowMemory?: boolean } = {}
): Promise<number> {
  console.log(`[HARVEST] Starting Strict Fast-ATS Harvest target >= ${targetFreshCount} fresh jobs...`);
  const raw = fs.readFileSync('companies.json', 'utf8');
  const allCompanies: CompanyEntry[] = JSON.parse(raw);

  const eligibleCompanies = allCompanies.filter((c) =>
    ['greenhouse', 'ashby', 'lever', 'workable', 'recruitee', 'breezy'].includes(c.ats.toLowerCase()) &&
    (!options.lowMemory || ['greenhouse', 'ashby', 'lever', 'workable'].includes(c.ats.toLowerCase())) &&
    (c.token || (c as any).slug)
  );

  const cursorFile = path.resolve('state/autoapply/portal-review/harvest-cursor.json');
  let currentOffset = 0;
  try {
    if (fs.existsSync(cursorFile)) {
      const parsed = JSON.parse(fs.readFileSync(cursorFile, 'utf8'));
      if (typeof parsed?.nextOffset === 'number') currentOffset = parsed.nextOffset;
    }
  } catch {}

  if (eligibleCompanies.length === 0) return 0;
  if (!Number.isInteger(currentOffset) || currentOffset < 0 || currentOffset >= eligibleCompanies.length) currentOffset = 0;
  const BOARDS_TO_SCAN = Math.min(options.lowMemory ? 12 : 800, eligibleCompanies.length);
  const deadline = Date.now() + (options.lowMemory ? 45_000 : 120_000);
  const slicedBoards: CompanyEntry[] = [];
  for (let i = 0; i < BOARDS_TO_SCAN; i++) {
    const idx = (currentOffset + i) % eligibleCompanies.length;
    slicedBoards.push(eligibleCompanies[idx]!);
  }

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
  const BATCH_SIZE = options.lowMemory ? 1 : 4;

  for (let i = 0; i < slicedBoards.length && insertedCount < targetFreshCount && Date.now() < deadline; i += BATCH_SIZE) {
    const batch = slicedBoards.slice(i, i + BATCH_SIZE);
    companiesPolled += batch.length;

    const batchResults = await Promise.all(
      batch.map(async (company) => {
        const slug = (company.token || (company as any).slug || '').trim();
        const ats = company.ats.toLowerCase();
        try {
          const adapter = ats === 'recruitee' ? listRecruitee : ats === 'breezy' ? listBreezy : undefined;
          if (adapter) {
            const jobs = await adapter({ ...company, token: slug } as any);
            return { company, jobs: jobs.map(job => ({ title: job.title, url: job.url, location: job.location || '', publishedAt: employerPublishedAt(job as unknown as Record<string, unknown>) })) };
          }
          const timeoutMs = Math.max(1, Math.min(4500, deadline - Date.now()));
          if (ats === 'greenhouse') return { company, jobs: await fetchGreenhouseJobs(slug, company.name, timeoutMs) };
          if (ats === 'ashby') return { company, jobs: await fetchAshbyJobs(slug, company.name, timeoutMs) };
          if (ats === 'lever') return { company, jobs: await fetchLeverJobs(slug, company.name, timeoutMs) };
          if (ats === 'workable') return { company, jobs: await fetchWorkableJobs(slug, company.name, timeoutMs) };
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

        // 1. Strict Role Filter
        if (!isStrictTechRole(job.title)) continue;

        // 2. Strict Location Filter
        if (!isStrictIndiaLocation(job.location, job.title)) continue;

        // 3. Normalization & Canonical Key
        const canon = canonicalRequisition(job.url);
        const canonKey = canon?.key || `${res.company.ats}:${res.company.name}:${job.title}`;
        const normUrl = job.url;

        // 4. Duplicate Check in SQLite
        const existing: any = checkStmt.get(canonKey, normUrl);
        if (existing) continue;

        // 5. Generate fresh Job ID & Payload
        const randId = `autoaply_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const nowIso = new Date().toISOString();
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
          provider: res.company.ats,
        };

        try {
          insertStmt.run(candidateId, randId, canonKey, normUrl, JSON.stringify(payloadObj));
          insertedCount++;
          console.log(`[HARVEST +${insertedCount}] Ingested: ${res.company.name} (${res.company.ats}) - "${job.title}" [${job.location}]`);
        } catch {}
      }
    }
  }

  db.close();
  const nextOffset = (currentOffset + companiesPolled) % eligibleCompanies.length;
  try {
    fs.mkdirSync(path.dirname(cursorFile), { recursive: true });
    fs.writeFileSync(cursorFile, JSON.stringify({ nextOffset, lastRunAt: new Date().toISOString() }, null, 2), 'utf8');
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
