import { boundedFetch } from '../src/fetchers/util.js';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { syncHourlyFreshJobsFromOriginMain } from './sync-hourly-from-origin.js';
import { runBestJobsHarvest } from './harvest-best-jobs.js';
import { isSupportedDirectAtsJobUrl } from '../src/autoapply/priority-scheduler.js';
import { unwrapDirectAtsApplicationUrl } from '../src/autoapply/url-unwrapper.js';
import { evaluateCandidateJobFit } from '../src/autoapply/candidate-fit-filter.js';
import { enforceQueueDatabaseInvariants } from '../src/contracts/system-invariants.js';
class LocalDomainRateLimiter {
  private readonly minDelayMs: number;
  private readonly nextAllowed = new Map<string, number>();
  private readonly cooldown = new Map<string, number>();
  constructor(minDelayMs = 600) { this.minDelayMs = minDelayMs; }
  canRequest(domain: string): boolean {
    const now = Date.now();
    return now >= (this.nextAllowed.get(domain) || 0) && now >= (this.cooldown.get(domain) || 0);
  }
  getCooldown(domain: string): number {
    return Math.max(0, Math.max(this.nextAllowed.get(domain) || 0, this.cooldown.get(domain) || 0) - Date.now());
  }
  recordRequest(domain: string): void {
    this.nextAllowed.set(domain, Date.now() + this.minDelayMs);
  }
  penalize(domain: string, factor = 2): void {
    const wait = this.minDelayMs * Math.max(1, factor);
    const until = Date.now() + wait;
    this.nextAllowed.set(domain, until);
    this.cooldown.set(domain, until);
  }
}

export const TARGET_DB_PATHS = [
  'state/autoapply/portal-review/queue.sqlite',
  'data/queue.sqlite',
].filter((p) => fs.existsSync(p));

export const DEAD_SLUGS_PATH = path.resolve('state/dead-board-slugs.json');
export const VERIFIED_LIVE_BOARDS_PATH = path.resolve('state/verified-live-boards.json');
export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export function loadDeadBoardSlugs(): Record<string, number> {
  try {
    if (fs.existsSync(DEAD_SLUGS_PATH)) {
      return JSON.parse(fs.readFileSync(DEAD_SLUGS_PATH, 'utf8'));
    }
  } catch {}
  return {};
}

export function saveDeadBoardSlugs(store: Record<string, number>): void {
  try {
    fs.mkdirSync(path.dirname(DEAD_SLUGS_PATH), { recursive: true });
    fs.writeFileSync(DEAD_SLUGS_PATH, JSON.stringify(store, null, 2), 'utf8');
  } catch {}
}

export function loadVerifiedLiveBoards(): Array<{ ats: string; slug: string; name: string }> {
  try {
    if (fs.existsSync(VERIFIED_LIVE_BOARDS_PATH)) {
      const data = JSON.parse(fs.readFileSync(VERIFIED_LIVE_BOARDS_PATH, 'utf8'));
      if (Array.isArray(data)) return data;
    }
  } catch {}
  return [];
}

export function saveVerifiedLiveBoards(boards: Array<{ ats: string; slug: string; name: string }>): void {
  try {
    fs.mkdirSync(path.dirname(VERIFIED_LIVE_BOARDS_PATH), { recursive: true });
    fs.writeFileSync(VERIFIED_LIVE_BOARDS_PATH, JSON.stringify(boards, null, 2), 'utf8');
  } catch {}
}

export interface HarvestedJob {
  company: string;
  title: string;
  location: string;
  url: string;
  ats: string;
  postedRecent?: boolean;
}

export function isPostedWithinHours(rawDate: unknown, maxHours = 72): boolean {
  if (!rawDate) return false;
  const ts = typeof rawDate === 'number' ? rawDate : Date.parse(String(rawDate));
  if (!Number.isFinite(ts) || ts <= 0) return false;
  const ageMs = Date.now() - ts;
  return ageMs >= -3600_000 && ageMs <= maxHours * 3600_000;
}

export function inferAts(url: string): string {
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

export interface FetchResult {
  data: any;
  status: number;
}

async function fetchJsonFast(url: string, timeoutMs = 8000, postBody?: string): Promise<FetchResult> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await boundedFetch(url, {
      method: postBody ? 'POST' : 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0.0.0',
        Accept: 'application/json',
        ...(postBody ? { 'Content-Type': 'application/json' } : {}),
      },
      body: postBody,
      signal: ctrl.signal,
    });
    if (!res.ok) return { data: null, status: res.status };
    const data = await res.json();
    return { data, status: res.status };
  } catch {
    return { data: null, status: 0 };
  } finally {
    clearTimeout(timer);
  }
}

export const TIER_0_HIGH_YIELD_BOARDS: Array<{ ats: string; slug: string; name: string }> = [
  // Verified Quant & Prop-Trading Direct ATS Boards (HTTP 200 live checked)
  { ats: 'greenhouse', slug: 'point72', name: 'Point72' },
  { ats: 'greenhouse', slug: 'squarepointcapital', name: 'Squarepoint Capital' },
  { ats: 'greenhouse', slug: 'imc', name: 'IMC Trading' },
  { ats: 'greenhouse', slug: 'aqr', name: 'AQR' },
  { ats: 'greenhouse', slug: 'india', name: 'AQR India' },
  { ats: 'greenhouse', slug: 'quberesearchandtechnologies', name: 'Qube Research & Technologies' },
  { ats: 'greenhouse', slug: 'worldquant', name: 'WorldQuant' },
  { ats: 'greenhouse', slug: 'jumptrading', name: 'Jump Trading' },
  { ats: 'greenhouse', slug: 'akunacapital', name: 'Akuna Capital' },
  { ats: 'greenhouse', slug: 'towerresearchcapital', name: 'Tower Research Capital' },
  { ats: 'greenhouse', slug: 'drweng', name: 'DRW' },
  { ats: 'greenhouse', slug: 'wehrtyou', name: 'Hudson River Trading' },
  { ats: 'greenhouse', slug: 'hrttalentcommunity', name: 'Hudson River Trading' },
  { ats: 'greenhouse', slug: 'janestreet', name: 'Jane Street' },
  { ats: 'greenhouse', slug: 'fiveringsllc', name: 'Five Rings' },
  { ats: 'greenhouse', slug: 'xtxmarketstechnologies', name: 'XTX Markets' },
  // Verified Tier-1 AI & Infrastructure Direct ATS Boards
  { ats: 'ashby', slug: 'openai', name: 'OpenAI' },
  { ats: 'greenhouse', slug: 'anthropic', name: 'Anthropic' },
  { ats: 'ashby', slug: 'snowflake', name: 'Snowflake' },
  { ats: 'ashby', slug: 'ramp', name: 'Ramp' },
  { ats: 'ashby', slug: 'elevenlabs', name: 'ElevenLabs' },
  { ats: 'greenhouse', slug: 'scaleai', name: 'Scale AI' },
  { ats: 'greenhouse', slug: 'figma', name: 'Figma' },
  { ats: 'ashby', slug: 'notion', name: 'Notion' },
  { ats: 'greenhouse', slug: 'vercel', name: 'Vercel' },
  // Verified HTTP 200 Tech / AI / Data / Fintech Direct ATS Boards
  { ats: 'greenhouse', slug: 'rubrik', name: 'Rubrik' },
  { ats: 'greenhouse', slug: 'databricks', name: 'Databricks' },
  { ats: 'greenhouse', slug: 'cloudflare', name: 'Cloudflare' },
  { ats: 'greenhouse', slug: 'gitlab', name: 'GitLab' },
  { ats: 'greenhouse', slug: 'grafanalabs', name: 'Grafana Labs' },
  { ats: 'greenhouse', slug: 'elastic', name: 'Elastic' },
  { ats: 'greenhouse', slug: 'mongodb', name: 'MongoDB' },
  { ats: 'greenhouse', slug: 'cockroachlabs', name: 'Cockroach Labs' },
  { ats: 'greenhouse', slug: 'coinbase', name: 'Coinbase' },
  { ats: 'greenhouse', slug: 'twilio', name: 'Twilio' },
  { ats: 'greenhouse', slug: 'okta', name: 'Okta' },
  { ats: 'greenhouse', slug: 'zscaler', name: 'Zscaler' },
  { ats: 'greenhouse', slug: 'druva', name: 'Druva' },
  { ats: 'greenhouse', slug: 'truveta', name: 'Truveta' },
  { ats: 'greenhouse', slug: 'enterpret', name: 'Enterpret' },
  { ats: 'ashby', slug: 'supabase', name: 'Supabase' },
  { ats: 'ashby', slug: 'linear', name: 'Linear' },
  { ats: 'ashby', slug: 'LangChain', name: 'LangChain' },
  { ats: 'ashby', slug: 'posthog', name: 'PostHog' },
  { ats: 'ashby', slug: 'railway', name: 'Railway' },
  { ats: 'ashby', slug: 'replit', name: 'Replit' },
  { ats: 'lever', slug: 'hevodata', name: 'Hevo Data' },
  { ats: 'lever', slug: 'cred', name: 'CRED' },
  { ats: 'lever', slug: 'zeta', name: 'Zeta' },
  // Additional Verified High-Velocity India / Bengaluru / Remote Tech Boards (HTTP 200)
  { ats: 'greenhouse', slug: 'datadog', name: 'Datadog' },
  { ats: 'greenhouse', slug: 'figma', name: 'Figma' },
  { ats: 'greenhouse', slug: 'airtable', name: 'Airtable' },
  { ats: 'greenhouse', slug: 'vercel', name: 'Vercel' },
  { ats: 'greenhouse', slug: 'newrelic', name: 'New Relic' },
  { ats: 'greenhouse', slug: 'pagerduty', name: 'PagerDuty' },
  { ats: 'greenhouse', slug: 'braze', name: 'Braze' },
  { ats: 'greenhouse', slug: 'mixpanel', name: 'Mixpanel' },
  { ats: 'greenhouse', slug: 'fivetran', name: 'Fivetran' },
  { ats: 'greenhouse', slug: 'starburst', name: 'Starburst' },
  { ats: 'greenhouse', slug: 'singlestore', name: 'SingleStore' },
  { ats: 'greenhouse', slug: 'neo4j', name: 'Neo4j' },
  { ats: 'greenhouse', slug: 'algolia', name: 'Algolia' },
  { ats: 'greenhouse', slug: 'contentful', name: 'Contentful' },
  { ats: 'greenhouse', slug: 'launchdarkly', name: 'LaunchDarkly' },
  { ats: 'greenhouse', slug: 'circleci', name: 'CircleCI' },
  { ats: 'greenhouse', slug: 'buildkite', name: 'Buildkite' },
  { ats: 'greenhouse', slug: 'jfrog', name: 'JFrog' },
  { ats: 'greenhouse', slug: 'tanium', name: 'Tanium' },
  { ats: 'greenhouse', slug: 'netskope', name: 'Netskope' },
  { ats: 'greenhouse', slug: 'zenoti', name: 'Zenoti' },
  { ats: 'greenhouse', slug: 'robinhood', name: 'Robinhood' },
  { ats: 'greenhouse', slug: 'reddit', name: 'Reddit' },
  { ats: 'greenhouse', slug: 'pinterest', name: 'Pinterest' },
  { ats: 'greenhouse', slug: 'dropbox', name: 'Dropbox' },
  { ats: 'greenhouse', slug: 'asana', name: 'Asana' },
  { ats: 'greenhouse', slug: 'duolingo', name: 'Duolingo' },
  { ats: 'greenhouse', slug: 'affirm', name: 'Affirm' },
  { ats: 'greenhouse', slug: 'toast', name: 'Toast' },
  { ats: 'greenhouse', slug: 'agoda', name: 'Agoda' },
  { ats: 'ashby', slug: 'elevenlabs', name: 'ElevenLabs' },
  { ats: 'ashby', slug: 'perplexity', name: 'Perplexity' },
  { ats: 'ashby', slug: 'weaviate', name: 'Weaviate' },
  { ats: 'ashby', slug: 'modal', name: 'Modal' },
  { ats: 'ashby', slug: 'baseten', name: 'Baseten' },
  { ats: 'ashby', slug: 'anyscale', name: 'Anyscale' },
  { ats: 'ashby', slug: 'composio', name: 'Composio' },
  { ats: 'ashby', slug: 'smallest', name: 'Smallest AI' },
  { ats: 'ashby', slug: 'ramp', name: 'Ramp' },
  { ats: 'ashby', slug: 'mercury', name: 'Mercury' },
  { ats: 'ashby', slug: 'vanta', name: 'Vanta' },
  { ats: 'ashby', slug: 'drata', name: 'Drata' },
  { ats: 'ashby', slug: 'sardine', name: 'Sardine' },
  { ats: 'ashby', slug: 'persona', name: 'Persona' },
  { ats: 'ashby', slug: 'resend', name: 'Resend' },
  { ats: 'ashby', slug: 'inngest', name: 'Inngest' },
  { ats: 'ashby', slug: 'neon', name: 'Neon' },
  { ats: 'ashby', slug: 'zed', name: 'Zed' },
  { ats: 'ashby', slug: 'warp', name: 'Warp' },
  { ats: 'lever', slug: 'palantir', name: 'Palantir' },
  { ats: 'lever', slug: 'outreach', name: 'Outreach' },
  { ats: 'lever', slug: 'highspot', name: 'Highspot' },
  { ats: 'lever', slug: 'porter', name: 'Porter' },
];

export async function harvestLiveFastAtsBoardsFromCompaniesJson(
  maxBoards = 650,
  opts: { includeTier0?: boolean; includeVerified?: boolean } = {}
): Promise<HarvestedJob[]> {
  const harvested: HarvestedJob[] = [];
  if (!fs.existsSync('companies.json')) return harvested;

  let companies: any[] = [];
  try {
    const parsed = JSON.parse(fs.readFileSync('companies.json', 'utf8'));
    companies = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.companies) ? parsed.companies : [];
  } catch {
    return harvested;
  }

  const deadSlugs = loadDeadBoardSlugs();
  const verifiedLiveBoards = loadVerifiedLiveBoards();
  const verifiedMap = new Map<string, { ats: string; slug: string; name: string }>();
  for (const b of verifiedLiveBoards) {
    const k = `${String(b.ats || '').toLowerCase()}:${String(b.slug || '').toLowerCase()}`;
    if (k !== ':') verifiedMap.set(k, b);
  }
  const now = Date.now();

  // Prioritize fast zero-auth ATS (Greenhouse, Lever, Ashby, Breezy, SmartRecruiters)
  // and boards with prior India hits. Skip any board quarantined within the last 7 days.
  const atsRank: Record<string, number> = {
    greenhouse: 0,
    lever: 1,
    ashby: 2,
    breezy: 3,
    smartrecruiters: 4,
    teamtailor: 5,
    recruitee: 6,
    workable: 6,
    workday: 7,
  };
  const fastSet = new Set(['greenhouse', 'ashby', 'lever', 'breezy', 'smartrecruiters', 'teamtailor', 'recruitee', 'workable']);
  const fastBoards = companies
    .filter((c) => {
      const ats = String(c.ats || c.provider || c.type || '').toLowerCase();
      const slug = String(c.slug || c.board || c.id || c.token || '').trim().toLowerCase();
      if (!fastSet.has(ats) || !slug) return false;
      const deadTimestamp = deadSlugs[`${ats}:${slug}`];
      if (deadTimestamp && now - deadTimestamp < SEVEN_DAYS_MS) {
        return false;
      }
      return true;
    })
    .sort((a, b) => {
      const aIndia = a.lastIndiaAt ? 1 : 0;
      const bIndia = b.lastIndiaAt ? 1 : 0;
      if (aIndia !== bIndia) return bIndia - aIndia;
      const ra = atsRank[String(a.ats || a.provider || a.type || '').toLowerCase()] ?? 9;
      const rb = atsRank[String(b.ats || b.provider || b.type || '').toLowerCase()] ?? 9;
      return ra - rb;
    });

  // Persistent cursor rotation across Tier-0, verifiedLiveBoards, and fastBoards so >=60% sweeps unvisited companies.json boards
  const cursorPath = path.resolve('state/harvest-cursor.json');
  let cursor = { tier0Offset: 0, verifiedOffset: 0, companiesOffset: 0 };
  try {
    if (fs.existsSync(cursorPath)) cursor = { ...cursor, ...JSON.parse(fs.readFileSync(cursorPath, 'utf8')) };
  } catch {}
  const includeTier0 = opts.includeTier0 ?? true;
  const includeVerified = opts.includeVerified ?? true;
  const tier0Limit = includeTier0 ? Math.min(TIER_0_HIGH_YIELD_BOARDS.length, Math.max(35, Math.floor(maxBoards * 0.35))) : 0;
  const tier0Offset = Number(cursor.tier0Offset || 0) % Math.max(1, TIER_0_HIGH_YIELD_BOARDS.length);
  const rotatedTier0 = includeTier0
    ? [
        ...TIER_0_HIGH_YIELD_BOARDS.slice(tier0Offset, tier0Offset + tier0Limit),
        ...TIER_0_HIGH_YIELD_BOARDS.slice(0, Math.max(0, tier0Limit - (TIER_0_HIGH_YIELD_BOARDS.length - tier0Offset))),
      ]
    : [];

  const verifiedFast = verifiedLiveBoards.filter((b: any) => fastSet.has(String(b.ats || b.provider || b.type || '').toLowerCase()));
  const verLimit = includeVerified ? Math.min(verifiedFast.length, Math.max(25, Math.floor(maxBoards * 0.25))) : 0;
  const verOffset = Number(cursor.verifiedOffset || 0) % Math.max(1, verifiedFast.length);
  const rotatedVerified = includeVerified
    ? [
        ...verifiedFast.slice(verOffset, verOffset + verLimit),
        ...verifiedFast.slice(0, Math.max(0, verLimit - (verifiedFast.length - verOffset))),
      ]
    : [];

  const freshBudget = Math.max(maxBoards - rotatedTier0.length - rotatedVerified.length, Math.floor(maxBoards * 0.6));
  const hourOffset = Number(cursor.companiesOffset || 0) % Math.max(1, fastBoards.length);
  const rotatedSlice = [
    ...fastBoards.slice(hourOffset, hourOffset + maxBoards),
    ...fastBoards.slice(0, Math.max(0, maxBoards - (fastBoards.length - hourOffset))),
  ];

  // Prepend rotated Tier-0 and capped verified live boards, keeping >=60% capacity for fresh companies.json slices
  const seenSlugs = new Set<string>();
  const selected: any[] = [];
  let freshCount = 0;
  for (const b of [...rotatedTier0, ...rotatedVerified, ...rotatedSlice]) {
    if (selected.length >= maxBoards) break;
    const ats = String(b.ats || b.provider || b.type || '').toLowerCase();
    const slug = String(b.slug || b.board || b.id || b.token || '').trim().toLowerCase();
    const key = `${ats}:${slug}`;
    if (fastSet.has(ats) && slug && !seenSlugs.has(key)) {
      seenSlugs.add(key);
      selected.push(b);
      if (!rotatedTier0.includes(b) && !rotatedVerified.includes(b)) freshCount++;
    }
  }

  try {
    fs.mkdirSync(path.dirname(cursorPath), { recursive: true });
    fs.writeFileSync(cursorPath, JSON.stringify({
      tier0Offset: includeTier0 ? (tier0Offset + tier0Limit) % Math.max(1, TIER_0_HIGH_YIELD_BOARDS.length) : tier0Offset,
      verifiedOffset: includeVerified ? (verOffset + verLimit) % Math.max(1, verifiedFast.length) : verOffset,
      companiesOffset: (hourOffset + Math.max(freshBudget, freshCount)) % Math.max(1, fastBoards.length),
      updatedAt: new Date().toISOString(),
    }), 'utf8');
  } catch {}

  let workableRateLimited = false;
  const nonWorkableSelected = selected.filter((b) => String(b.ats || b.provider || b.type || '').toLowerCase() !== 'workable');
  const workableSelected = selected.filter((b) => String(b.ats || b.provider || b.type || '').toLowerCase() === 'workable');
  for (const [laneList, laneConcurrency] of [[nonWorkableSelected, 28], [workableSelected, 2]] as Array<[any[], number]>) {
    for (let i = 0; i < laneList.length; i += laneConcurrency) {
      if (laneList === workableSelected && workableRateLimited) break;
      const batch = laneList.slice(i, i + laneConcurrency);
    const batchResults = await Promise.all(
      batch.map(async (b): Promise<HarvestedJob[]> => {
        const ats = String(b.ats || b.provider || b.type || '').toLowerCase();
        const slug = String(b.slug || b.board || b.id || b.token || '').trim();
        const companyName = String(b.name || b.company || slug).trim();
        if (!slug) return [];

        const jobsOut: HarvestedJob[] = [];
        if (ats === 'greenhouse') {
          const { data, status } = await fetchJsonFast(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs`);
          if (status === 404) deadSlugs[`${ats}:${slug.toLowerCase()}`] = now;
          const list = Array.isArray(data?.jobs) ? data.jobs : [];
          for (const j of list) {
            const offLocs = Array.isArray(j.offices)
              ? j.offices.map((o: any) => o?.name || o?.location || '').filter(Boolean).join(', ')
              : '';
            const loc = [j.location?.name, offLocs].filter(Boolean).join(', ');
            const rawAbs = String(j.absolute_url || '');
            const url =
              /greenhouse\.io/i.test(rawAbs) && rawAbs
                ? rawAbs
                : j.id
                ? `https://boards.greenhouse.io/${slug}/jobs/${j.id}`
                : rawAbs;
            if (url) jobsOut.push({ company: companyName, title: String(j.title || ''), location: loc, url, ats: 'greenhouse', postedRecent: isPostedWithinHours(j.updated_at || j.first_published, 72) });
          }
        } else if (ats === 'ashby') {
          const { data, status } = await fetchJsonFast(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}`);
          if (status === 404) deadSlugs[`${ats}:${slug.toLowerCase()}`] = now;
          const list = Array.isArray(data?.jobs) ? data.jobs : [];
          for (const j of list) {
            const secLocs = Array.isArray(j.secondaryLocations)
              ? j.secondaryLocations.map((s: any) => String(s?.location || s || '')).filter(Boolean).join(', ')
              : '';
            const baseLocParts = Array.from(new Set(
              [j.location, j.address?.postalAddress?.addressLocality, secLocs]
                .map((x) => String(x || '').trim())
                .filter(Boolean)
            ));
            const baseLocText = baseLocParts.join(', ');
            const remoteTag = j.isRemote && !/\bremote\b/i.test(baseLocText) ? 'Remote' : '';
            const loc = [...baseLocParts, remoteTag].filter(Boolean).join(', ');
            const rawUrl = String(j.jobUrl || j.applyUrl || '');
            const url =
              /ashbyhq\.com/i.test(rawUrl) && rawUrl
                ? rawUrl
                : j.id
                ? `https://jobs.ashbyhq.com/${slug}/${j.id}/application`
                : rawUrl;
            if (url) jobsOut.push({ company: companyName, title: String(j.title || ''), location: loc, url, ats: 'ashby', postedRecent: isPostedWithinHours(j.publishedAt || j.updatedAt, 72) });
          }
        } else if (ats === 'lever') {
          const { data, status } = await fetchJsonFast(`https://api.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json`);
          if (status === 404) deadSlugs[`${ats}:${slug.toLowerCase()}`] = now;
          const list = Array.isArray(data) ? data : [];
          for (const j of list) {
            const allLocs = Array.isArray(j.categories?.allLocations) ? j.categories.allLocations.filter(Boolean).join(', ') : '';
            const loc = [j.categories?.location, allLocs, j.workplaceType].filter(Boolean).join(', ');
            const rawUrl = String(j.applyUrl || j.hostedUrl || '');
            const url =
              /jobs\.lever\.co/i.test(rawUrl) && rawUrl
                ? rawUrl
                : j.id
                ? `https://jobs.lever.co/${slug}/${j.id}/apply`
                : rawUrl;
            if (url) jobsOut.push({ company: companyName, title: String(j.text || ''), location: loc, url, ats: 'lever', postedRecent: isPostedWithinHours(j.createdAt, 72) });
          }
        } else if (ats === 'smartrecruiters') {
          const { data, status } = await fetchJsonFast(`https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(slug)}/postings?limit=100`);
          if (status === 404) deadSlugs[`${ats}:${slug.toLowerCase()}`] = now;
          const list = Array.isArray(data?.content) ? data.content : [];
          for (const j of list) {
            const loc = [j.location?.city, j.location?.region, j.location?.country, j.location?.remote ? 'Remote' : ''].filter(Boolean).join(', ');
            const url = `https://jobs.smartrecruiters.com/${slug}/${j.id}`;
            if (j.id) jobsOut.push({ company: companyName, title: String(j.name || ''), location: loc, url, ats: 'smartrecruiters', postedRecent: isPostedWithinHours(j.releasedDate, 72) });
          }
        } else if (ats === 'breezy') {
          const { data, status } = await fetchJsonFast(`https://${encodeURIComponent(slug)}.breezy.hr/json`);
          if (status === 404) deadSlugs[`${ats}:${slug.toLowerCase()}`] = now;
          const list = Array.isArray(data) ? data : [];
          for (const j of list) {
            const loc = [j.location?.name, j.location?.city, j.location?.country?.name, j.location?.is_remote ? 'Remote' : ''].filter(Boolean).join(', ');
            const url = String(j.url || '');
            if (url) jobsOut.push({ company: companyName, title: String(j.name || ''), location: loc, url, ats: 'breezy', postedRecent: isPostedWithinHours(j.published_date, 72) });
          }
        } else if (ats === 'recruitee') {
          const { data, status } = await fetchJsonFast(`https://${encodeURIComponent(slug)}.recruitee.com/api/offers/`);
          if (status === 404) deadSlugs[`${ats}:${slug.toLowerCase()}`] = now;
          const list = Array.isArray(data?.offers) ? data.offers : [];
          for (const j of list) {
            const locParts = Array.from(new Set(
              [j.location, j.city, j.country, j.remote ? 'Remote' : '']
                .map((x) => String(x || '').trim())
                .filter(Boolean)
            ));
            const url = String(j.careers_url || (j.slug ? `https://${slug}.recruitee.com/o/${j.slug}` : ''));
            if (url) jobsOut.push({ company: companyName, title: String(j.title || ''), location: locParts.join(', '), url, ats: 'recruitee', postedRecent: isPostedWithinHours(j.published_at || j.created_at, 72) });
          }
        } else if (ats === 'teamtailor') {
          const { data, status } = await fetchJsonFast(`https://${encodeURIComponent(slug)}.teamtailor.com/jobs.json`);
          if (status === 404) deadSlugs[`${ats}:${slug.toLowerCase()}`] = now;
          const list = Array.isArray(data?.jobs) ? data.jobs : Array.isArray(data) ? data : [];
          for (const j of list) {
            const locList = Array.isArray(j.locations)
              ? j.locations.map((l: any) => [l?.city, l?.country, l?.name].filter(Boolean).join(', ')).filter(Boolean)
              : [];
            const remoteStr = /fully|remote/i.test(String(j.remote_status || '')) ? 'Remote' : '';
            const loc = Array.from(new Set([j.location, ...locList, remoteStr].map((x) => String(x || '').trim()).filter(Boolean))).join(', ');
            const url = String(j.links?.careersite_job_url || j.url || (j.id ? `https://${slug}.teamtailor.com/jobs/${j.id}` : ''));
            if (url) jobsOut.push({ company: companyName, title: String(j.title || ''), location: loc, url, ats: 'teamtailor', postedRecent: isPostedWithinHours(j.updated_at || j.created_at, 72) });
          }
        } else if (ats === 'workable') {
          if (!workableRateLimited) {
            const { data, status } = await fetchJsonFast(`https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(slug)}`);
            if (status === 429) workableRateLimited = true;
            else if (status === 404) deadSlugs[`${ats}:${slug.toLowerCase()}`] = now;
            const list = Array.isArray(data?.jobs) ? data.jobs : [];
            for (const j of list) {
              if (!j?.shortcode) continue;
              const locs = Array.isArray(j.locations)
                ? j.locations.map((l: any) => [l?.city, l?.region, l?.country].filter(Boolean).join(', ')).filter(Boolean)
                : [];
              const baseLoc = [j.city, j.state, j.country, ...locs].filter(Boolean).join(', ');
              const loc = j.telecommuting && !/\bremote\b/i.test(baseLoc) ? [baseLoc, 'Remote'].filter(Boolean).join(', ') : baseLoc;
              const url = `https://apply.workable.com/${encodeURIComponent(slug)}/j/${encodeURIComponent(String(j.shortcode))}/apply`;
              jobsOut.push({ company: companyName, title: String(j.title || ''), location: loc, url, ats: 'workable', postedRecent: isPostedWithinHours(j.published_on || j.created_at, 72) });
            }
          }
        } else if (ats === 'workday') {
          const tenant = slug;
          const site = String(b.site || 'External_Career_Site');
          const host = String(b.host || 'wd3');
          const hostPrefix = host.includes('.') ? host : `${host}.myworkdayjobs.com`;
          const cxsUrl = `https://${tenant}.${hostPrefix}/wday/cxs/${tenant}/${site}/jobs`;
          const { data, status } = await fetchJsonFast(
            cxsUrl,
            5000,
            JSON.stringify({ limit: 20, offset: 0, searchText: 'Bengaluru' })
          );
          if (status === 404) deadSlugs[`${ats}:${slug.toLowerCase()}`] = now;
          const postings = Array.isArray(data?.jobPostings) ? data.jobPostings : [];
          for (const p of postings) {
            const loc = String(p.locationsText || 'Bengaluru, India');
            const pathPart = String(p.externalPath || '');
            const url = pathPart ? `https://${tenant}.${hostPrefix}/en-US/${site}${pathPart.startsWith('/') ? '' : '/'}${pathPart}` : '';
            if (url) {
              jobsOut.push({ company: companyName, title: String(p.title || ''), location: loc, url, ats: 'workday', postedRecent: isPostedWithinHours(p.postedOn, 72) });
            }
          }
        }
        if (jobsOut.length > 0) {
          verifiedMap.set(`${ats}:${slug.toLowerCase()}`, { ats, slug, name: companyName });
        }
        return jobsOut;
      })
    );
    for (const res of batchResults) harvested.push(...res);
    }
  }

  saveDeadBoardSlugs(deadSlugs);
  saveVerifiedLiveBoards(Array.from(verifiedMap.values()));
  return harvested;
}

export const VERIFIED_WORKDAY_BENGALURU_GCCS: Array<{ name: string; origin: string; tenant: string; site: string }> = [
  { name: 'Walmart', origin: 'https://walmart.wd5.myworkdayjobs.com', tenant: 'walmart', site: 'WalmartExternal' },
  { name: 'Target', origin: 'https://target.wd5.myworkdayjobs.com', tenant: 'target', site: 'targetcareers' },
  { name: 'Adobe', origin: 'https://adobe.wd5.myworkdayjobs.com', tenant: 'adobe', site: 'external_experienced' },
  { name: 'Cisco', origin: 'https://cisco.wd5.myworkdayjobs.com', tenant: 'cisco', site: 'Cisco_Careers' },
  { name: 'Autodesk', origin: 'https://autodesk.wd1.myworkdayjobs.com', tenant: 'autodesk', site: 'Ext' },
  { name: 'Salesforce', origin: 'https://salesforce.wd12.myworkdayjobs.com', tenant: 'salesforce', site: 'External_Career_Site' },
  { name: 'NVIDIA', origin: 'https://nvidia.wd5.myworkdayjobs.com', tenant: 'nvidia', site: 'NVIDIAExternalCareerSite' },
  { name: 'Mastercard', origin: 'https://mastercard.wd1.myworkdayjobs.com', tenant: 'mastercard', site: 'CorporateCareers' },
  { name: 'NatWest Group', origin: 'https://natwest.wd3.myworkdayjobs.com', tenant: 'natwest', site: 'RBS' },
  { name: 'AstraZeneca', origin: 'https://astrazeneca.wd3.myworkdayjobs.com', tenant: 'astrazeneca', site: 'Careers' },
  { name: 'ServiceNow', origin: 'https://servicenow.wd1.myworkdayjobs.com', tenant: 'servicenow', site: 'Careers' },
  { name: 'Dell', origin: 'https://dell.wd1.myworkdayjobs.com', tenant: 'dell', site: 'External' },
];

export const workdayRateLimiter = new LocalDomainRateLimiter(600);

export async function harvestLiveWorkdayBengaluruGccJobs(maxPages = 2): Promise<HarvestedJob[]> {
  const out: HarvestedJob[] = [];
  const offsets = Array.from({ length: maxPages }, (_, i) => i * 20);

  for (const gcc of VERIFIED_WORKDAY_BENGALURU_GCCS) {
    const domain = new URL(gcc.origin).hostname;
    for (const offset of offsets) {
      if (!workdayRateLimiter.canRequest(domain)) {
        const waitMs = workdayRateLimiter.getCooldown(domain);
        if (waitMs > 0) {
          await new Promise((r) => setTimeout(r, waitMs));
        }
      }
      workdayRateLimiter.recordRequest(domain);

      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5500);
      try {
        const cxsUrl = `${gcc.origin}/wday/cxs/${gcc.tenant}/${gcc.site}/jobs`;
        const facetPayload = {
          appliedFacets: { locationHierarchy1: ['d8a43690d8071000a6e34c9c8ef10000'] },
          limit: 20,
          offset,
          searchText: '',
        };

        let res = await boundedFetch(cxsUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
          },
          body: JSON.stringify(facetPayload),
          signal: ctrl.signal,
        });

        if (res.status === 429) {
          workdayRateLimiter.penalize(domain, 2);
          break;
        }

        let data = (res.ok ? await res.json().catch(() => null) : null) as any;
        let postings = Array.isArray(data?.jobPostings) ? data.jobPostings : [];

        if (postings.length === 0) {
          const searchPayload = {
            appliedFacets: {},
            limit: 20,
            offset,
            searchText: 'Bengaluru',
          };
          const sRes = await boundedFetch(cxsUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
            },
            body: JSON.stringify(searchPayload),
            signal: ctrl.signal,
          });
          if (sRes.status === 429) {
            workdayRateLimiter.penalize(domain, 2);
            break;
          }
          if (sRes.ok) {
            data = await sRes.json().catch(() => null);
            postings = Array.isArray(data?.jobPostings) ? data.jobPostings : [];
          }
        }

        for (const p of postings) {
          if (!p.externalPath || !p.title) continue;
          const loc = String(p.locationsText || 'Bengaluru, India');
          const url = `${gcc.origin}/${gcc.site}${p.externalPath}`;
          out.push({
            company: gcc.name,
            title: String(p.title),
            location: loc,
            url,
            ats: 'workday',
            postedRecent: isPostedWithinHours(p.postedOn, 72),
          });
        }

        if (postings.length < 20) break;
      } catch {
        // Continue to next company on network error
      } finally {
        clearTimeout(timer);
      }
    }
  }
  return out;
}

export async function runHourly100JobsHarvester(): Promise<{
  databasesUpdated: string[];
  rawHarvested: number;
  targetFitMatched: number;
  insertedOrBoosted: number;
  insertedNew: number;
  boostedExisting: number;
  wavesRun: number;
}> {
  const maxBoards = Number(process.env.HARVEST_MAX_BOARDS || 900);
  const minNew = Number(process.env.HARVEST_MIN_NEW || 40);
  const maxWaves = process.env.HARVEST_EXPORT_PATH ? 1 : Number(process.env.HARVEST_MAX_WAVES || 4);
  let skipWorkday = process.env.HARVEST_SKIP_WORKDAY === '1';
  if (!skipWorkday && process.env.FORCE_WORKDAY_HARVEST !== '1' && !process.env.HARVEST_EXPORT_PATH) {
    if (fs.existsSync('STOP_AUTOAPPLY.flag')) {
      skipWorkday = true;
    } else if (fs.existsSync('state/autoapply/portal-review/queue.sqlite')) {
      try {
        const wdb = new DatabaseSync('state/autoapply/portal-review/queue.sqlite', { readOnly: true });
        const wdRow = wdb.prepare("SELECT COUNT(*) AS c FROM applications WHERE status = 'queued' AND (normalized_url LIKE '%myworkdayjobs.com%' OR normalized_url LIKE '%myworkdaysite.com%')").get() as { c?: number } | undefined;
        wdb.close();
        if (Number(wdRow?.c || 0) >= 800) skipWorkday = true;
      } catch {}
    }
  }

  const currentDbPaths = [
    'state/autoapply/portal-review/queue.sqlite',
    'data/queue.sqlite',
  ].filter((p) => fs.existsSync(p));

  let totalRawHarvested = 0;
  let totalFitMatched = 0;
  let totalInsertedNew = 0;
  let freshFastWaveInserts = 0;
  let totalBoostedExisting = 0;
  let wavesRun = 0;

  // 1. Run origin/data + origin/main + local out/matches.json sync ONCE before DB wave loop
  if (!process.env.HARVEST_EXPORT_PATH) {
    try {
      const syncRes = await syncHourlyFreshJobsFromOriginMain();
      totalInsertedNew += syncRes.insertedFresh;
      totalBoostedExisting += syncRes.boostedExisting;
    } catch {}
  }

  for (let wave = 1; wave <= maxWaves; wave++) {
    wavesRun = wave;
    const [fastAtsJobs, workdayJobs] = await Promise.all([
      harvestLiveFastAtsBoardsFromCompaniesJson(maxBoards, { includeTier0: wave === 1, includeVerified: wave === 1 }),
      wave === 1 && !skipWorkday ? harvestLiveWorkdayBengaluruGccJobs().catch(() => []) : Promise.resolve([]),
    ]);
    const liveJobs = [...fastAtsJobs, ...workdayJobs];
    totalRawHarvested += liveJobs.length;
    const fitJobs: HarvestedJob[] = [];

    for (const j of liveJobs) {
      const unwrapped = unwrapDirectAtsApplicationUrl(j.url);
      if (!isSupportedDirectAtsJobUrl(unwrapped)) continue;
      const fit = evaluateCandidateJobFit({
        company: j.company,
        title: j.title,
        location: j.location,
        url: unwrapped,
      });
      const loosen = process.env.HARVEST_LOOSEN_FIT === '1';
      const hardBlock =
        fit.reason === 'isolated_tenant' ||
        fit.reason === 'clinical_non_tech_polluter' ||
        fit.reason === 'foreign_geo_locked_remote';
      if (!fit.allowed && !(loosen && !hardBlock)) continue;
      if (!fit.isIndia && !/\b(?:remote|anywhere|global|india)\b/i.test(j.location)) continue;
      fitJobs.push({ ...j, url: unwrapped, ats: inferAts(unwrapped) });
    }
    totalFitMatched += fitJobs.length;

    if (process.env.HARVEST_EXPORT_PATH) {
      const dest = process.env.HARVEST_EXPORT_PATH;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, JSON.stringify(fitJobs));
      return {
        databasesUpdated: [],
        rawHarvested: liveJobs.length,
        targetFitMatched: fitJobs.length,
        insertedOrBoosted: 0,
        insertedNew: 0,
        boostedExisting: 0,
        wavesRun: 1,
      };
    }

    for (const dbPath of currentDbPaths) {
      const isPrimaryDb = dbPath.endsWith('portal-review/queue.sqlite') || currentDbPaths.length === 1;
      const db = new DatabaseSync(dbPath);
      db.exec('PRAGMA busy_timeout = 15000; PRAGMA journal_mode = WAL;');

      try {
        let acquired = false;
        let retries = 10;
        while (retries-- > 0) {
          try {
            db.exec('BEGIN IMMEDIATE');
            acquired = true;
            break;
          } catch (err: any) {
            if (/database is locked/i.test(err?.message || '') && retries > 0) {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
              continue;
            }
            break;
          }
        }

        const hasAppsTable = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='applications'").all() as any[]).length > 0;
        const hasJobsTable = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='jobs'").all() as any[]).length > 0;

        if (hasAppsTable) {
          const existingRows = db.prepare('SELECT id, normalized_url, status, last_error, payload FROM applications').all() as any[];
          const existingByUrl = new Map<string, { id: string; status: string; last_error: string; payload: any }>();
          for (const row of existingRows) {
            if (row.normalized_url) {
              let p: any = {};
              try { p = JSON.parse(row.payload); } catch {}
              const u = String(row.normalized_url).trim();
              const rec = { id: row.id, status: row.status, last_error: String(row.last_error || ''), payload: p };
              existingByUrl.set(u, rec);
              existingByUrl.set(u.replace(/\/$/, ''), rec);
            }
          }

          const candidateId = (() => { try { const c = JSON.parse(fs.readFileSync('state/autoapply/portal-review/candidate.json', 'utf8')); return require('node:crypto').createHash('sha256').update(String(c.personal?.email || '').trim().toLowerCase()).digest('hex').slice(0, 20); } catch { return '2e533f7f49798b955338'; } })();
          const insertStmt = db.prepare(`
            INSERT OR IGNORE INTO applications (candidate_id, id, canonical_key, normalized_url, status, payload, owner, expires)
            VALUES (?, ?, ?, ?, 'queued', ?, NULL, NULL)
          `);
          const updateStmt = db.prepare(`
            UPDATE applications SET payload = ?, owner = NULL, expires = NULL WHERE id = ?
          `);
          const resurrectAppStmt = db.prepare(`
            UPDATE applications SET status = 'queued', last_error = NULL, owner = NULL, expires = NULL WHERE id = ?
          `);

          for (const job of fitJobs) {
            const normUrl = job.url.trim();
            const existing = existingByUrl.get(normUrl) || existingByUrl.get(normUrl.replace(/\/$/, ''));
            const freshTier = job.postedRecent ? 3 : 2;
            const nowIso = new Date().toISOString();

            if (!existing) {
              const id = `harvest_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
              const canonicalKey = `${job.ats}:${job.company.toLowerCase().replace(/[^a-z0-9]+/g, '-')}:${id}`;
              const payload = JSON.stringify({
                id,
                canonicalKey,
                externalJobId: '',
                url: normUrl,
                jobUrl: normUrl,
                company: job.company,
                title: job.title,
                location: job.location,
                ats: job.ats,
                jobBoard: job.ats,
                provider: job.ats,
                status: 'queued',
                retryCount: 0,
                postedAt: nowIso,
                publishedAt: nowIso,
                discoveredAt: nowIso,
                isHourlyFresh: Boolean(job.postedRecent),
                is_hourly_fresh: freshTier,
                priorityBonus: 5000,
              });
              const res = insertStmt.run(candidateId, id, canonicalKey, normUrl, payload);
              if (res.changes > 0) {
                existingByUrl.set(normUrl, { id, status: 'queued', last_error: '', payload: {} });
                if (isPrimaryDb) {
                  totalInsertedNew++;
                  if (job.ats !== 'workday') freshFastWaveInserts++;
                }
              }
            } else if (existing.status === 'queued' || existing.status === 'skipped') {
              const p = existing.payload || {};
              const sa = p.submissionAttempted === true && !String(p.submissionPhase || '').startsWith('q02_pre_submit');
              const skipErr = String(existing.last_error || p.last_error || p.lastStatusReason || p.reasonCode || p.reason || '');
              const permanentSkip = /REJECTED_NON_TECH|POLLUTER|FOREIGN|NO_TECH_ROLE_SIGNAL|INELIGIBLE|EXCEEDS_MAX_EXPERIENCE|ROLE_MISMATCH|MANUAL_PARKED|QUEUE_HYGIENE_NON_FIT/i.test(skipErr);
              const parkedOrReceipt = p.receipt || permanentSkip;
              if (sa || parkedOrReceipt) {
                continue;
              }
              p.id = p.id || existing.id;
              p.status = 'queued';
              p.url = p.url || normUrl;
              p.jobUrl = p.jobUrl || normUrl;
              p.jobBoard = p.jobBoard || job.ats;
              p.provider = p.provider || job.ats;
              p.ats = p.ats || job.ats;
              p.postedAt = p.postedAt || nowIso;
              p.publishedAt = p.publishedAt || p.postedAt;
              p.retryCount = p.retryCount ?? 0;
              p.location = job.location || p.location || 'India';
              p.title = job.title || p.title;
              p.company = job.company || p.company;
              p.isHourlyFresh = Boolean(job.postedRecent || p.isHourlyFresh);
              p.is_hourly_fresh = freshTier;
              p.priorityBonus = Math.max(p.priorityBonus || 0, 5000);
              const postedAgeMs = Date.parse(String(p.postedAt || p.publishedAt || '')) || 0;
              const isZombieOver540d = postedAgeMs > 0 && (Date.now() - postedAgeMs) > 540 * 86400_000;
              if (!isZombieOver540d) p.boostedAt = nowIso;
              else delete p.boostedAt;
              delete p.last_error;
              delete p.error;
              delete p.reasonCode;
              delete p.reason;
              updateStmt.run(JSON.stringify(p), existing.id);
              if (existing.status === 'skipped') {
                resurrectAppStmt.run(existing.id);
                if (isPrimaryDb) totalInsertedNew++;
              } else if (isPrimaryDb) {
                totalBoostedExisting++;
              }
            }
          }
        }

        if (hasJobsTable) {
          const existingJobRows = db.prepare('SELECT id, url, status FROM jobs').all() as any[];
          const existingJobsByUrl = new Map<string, { id: number; status: string }>();
          for (const row of existingJobRows) {
            if (row.url) {
              const u = String(row.url).trim();
              existingJobsByUrl.set(u, { id: row.id, status: row.status });
              existingJobsByUrl.set(u.replace(/\/$/, ''), { id: row.id, status: row.status });
            }
          }

          const insertJobStmt = db.prepare(`
            INSERT OR IGNORE INTO jobs (company, title, url, location, ats, status, is_hourly_fresh)
            VALUES (?, ?, ?, ?, ?, 'queued', ?)
          `);
          const updateJobStmt = db.prepare(`
            UPDATE jobs SET status = 'queued', is_hourly_fresh = MAX(COALESCE(is_hourly_fresh, 0), ?), location = ?, last_error = NULL WHERE id = ? AND status IN ('queued', 'skipped')
          `);

          for (const job of fitJobs) {
            const normUrl = job.url.trim();
            const existing = existingJobsByUrl.get(normUrl) || existingJobsByUrl.get(normUrl.replace(/\/$/, ''));
            const freshTier = job.postedRecent ? 3 : 2;
            if (!existing) {
              insertJobStmt.run(job.company, job.title, normUrl, job.location, job.ats, freshTier);
            } else if (existing.status === 'queued' || existing.status === 'skipped') {
              updateJobStmt.run(freshTier, job.location || 'India', existing.id);
            }
          }
        }

        if (acquired) {
          db.exec('COMMIT');
        }
      } catch (err: any) {
        try { db.exec('ROLLBACK'); } catch {}
        if (!/database is locked/i.test(err?.message || '')) {
          throw err;
        }
      } finally {
        db.close();
      }
    }

    if (freshFastWaveInserts >= minNew) break;
  }

  // Scheduled Tier-0 Quant/AI-Lab + JobSpy + active-CDP HiringCafe harvest integration
  if (!process.env.HARVEST_EXPORT_PATH && process.env.HARVEST_SKIP_BEST_EXT !== '1') {
    let cdpUp = false;
    try {
      const vRes = await fetch('http://127.0.0.1:9333/json/version', { signal: AbortSignal.timeout(1200) });
      cdpUp = vRes.ok;
    } catch {}
    try {
      const bestRes = await runBestJobsHarvest({
        applyDb: true,
        withJobspy: process.env.HARVEST_SKIP_JOBSPY !== '1',
        withHiringCafeCdp: cdpUp && process.env.HARVEST_SKIP_HIRINGCAFE !== '1',
      });
      totalRawHarvested += Number(bestRes?.rawPostings || 0);
      totalFitMatched += Number(bestRes?.matchedCount || 0);
      totalInsertedNew += Number(bestRes?.dbSync?.dbInserted || 0);
      totalBoostedExisting += Number(bestRes?.dbSync?.dbBoosted || 0);
    } catch (err: any) {
      console.warn('[HARVESTER] Best-jobs / JobSpy / HiringCafe extension warning:', err?.message || err);
    }
  }

  // Ticket GEN-282: Re-enforce queue database invariants immediately after batch commit
  try {
    for (const dbPath of currentDbPaths) {
      enforceQueueDatabaseInvariants(dbPath);
    }
  } catch (err: any) {
    console.warn('[HARVESTER] Invariant enforcement warning:', err?.message || err);
  }

  return {
    databasesUpdated: currentDbPaths,
    rawHarvested: totalRawHarvested,
    targetFitMatched: totalFitMatched,
    insertedOrBoosted: totalInsertedNew + totalBoostedExisting,
    insertedNew: totalInsertedNew,
    boostedExisting: totalBoostedExisting,
    wavesRun,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  runHourly100JobsHarvester()
    .then((r) => console.log('Hourly harvester run completed:', r))
    .catch((err) => {
      console.error('Hourly harvester failed:', err);
      process.exit(1);
    });
}
