/**
 * scripts/harvest-amazon-quant.ts
 * Targeted FAANG, AI-Lab, Quant/HFT, and Amazon India harvester.
 *
 * 1. Verifies and adds missing genuine Tier-1 Quant/AI-Lab/Fintech boards to companies.json
 *    (--add-boards). Never adds ISOLATED_TENANTS (Stripe, PayPal), false-positive matches
 *    (citadel-ai Tokyo startup), or SpaceX-backed polluter URLs.
 * 2. Pulls live fast-ATS postings (Greenhouse/Ashby/Lever) from Tier-1 Quant/HFT/AI-Lab/BigTech
 *    boards, filters strictly through evaluateCandidateJobFit() + classifyJobTitlesBatch(),
 *    deduplicates against queue.sqlite (including appliedCoTitles and Q02-limbo), and inserts
 *    fresh India/Global-Remote matches into queue.sqlite (--apply-db).
 * 3. Pulls Amazon India public JSON API (with Accept-Encoding: identity to avoid Node/undici's
 *    1022-byte chunked-gzip truncation bug), filters out managers/non-tech/senior roles, records
 *    new listings cleanly as paused_for_review (last_error='MANUAL_AMAZON_LOGIN', never burning
 *    headless Cline turns), and writes out/manual-cu/amazon-india-shortlist.{json,md}.
 * 4. Pulls proprietary/login-walled Tier-1 India feeds (Rippling API, Millennium Eightfold,
 *    Microsoft PCSX, Netflix Eightfold) into out/manual-cu/faang-quant-manual-shortlist.json.
 *
 * Usage:
 *   npx tsx scripts/harvest-amazon-quant.ts
 *   npx tsx scripts/harvest-amazon-quant.ts --add-boards --apply-db
 *   npx tsx scripts/harvest-amazon-quant.ts --list-amazon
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

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_AGE_DAYS = 540;

interface BoardSpec {
  name: string;
  ats: 'greenhouse' | 'ashby' | 'lever' | 'eightfold' | 'smartrecruiters';
  token: string;
  industry: 'tech' | 'fintech' | 'quant';
  site?: string;
}

interface RawPosting {
  source: string;
  company: string;
  title: string;
  location: string;
  url: string;
  postedAt: string;
  externalId?: string;
  qualifications?: string;
  isIntern?: boolean;
  universityJob?: boolean;
}

// Verified genuine Tier-1 boards missing prior to this wave (zero false positives, zero ISOLATED_TENANTS).
const MISSING_TIER1_BOARDS: BoardSpec[] = [
  { name: 'DRW', ats: 'greenhouse', token: 'drweng', industry: 'quant' },
  { name: 'XTX Markets', ats: 'greenhouse', token: 'xtxmarketstechnologies', industry: 'quant' },
  { name: 'Millennium Management', ats: 'eightfold', token: 'mlp.eightfold.ai', site: 'mlp.com', industry: 'quant' },
  { name: 'Thinking Machines Lab', ats: 'ashby', token: 'thinkingmachines', industry: 'tech' },
  { name: 'Midjourney', ats: 'ashby', token: 'midjourney', industry: 'tech' },
  { name: 'Magic', ats: 'ashby', token: 'magic', industry: 'tech' },
  { name: 'Chime', ats: 'greenhouse', token: 'chime', industry: 'fintech' },
  { name: 'PhonePe', ats: 'smartrecruiters', token: 'PHONEPELIMITED', industry: 'fintech' },
];

// Full fast-ATS Tier-1 Quant/HFT, AI-Lab, BigTech, and Top India Product sweep list.
const TIER1_FAST_BOARDS: BoardSpec[] = [
  // Quant / HFT
  { name: 'Jane Street', ats: 'greenhouse', token: 'janestreet', industry: 'quant' },
  { name: 'Jump Trading', ats: 'greenhouse', token: 'jumptrading', industry: 'quant' },
  { name: 'Hudson River Trading', ats: 'greenhouse', token: 'hrttalentcommunity', industry: 'quant' },
  { name: 'Hudson River Trading', ats: 'greenhouse', token: 'wehrtyou', industry: 'quant' },
  { name: 'Optiver', ats: 'greenhouse', token: 'optiverprivate', industry: 'quant' },
  { name: 'IMC Trading', ats: 'greenhouse', token: 'imc', industry: 'quant' },
  { name: 'IMC Trading', ats: 'greenhouse', token: 'imcoinvest', industry: 'quant' },
  { name: 'Tower Research Capital', ats: 'greenhouse', token: 'castletontower', industry: 'quant' },
  { name: 'Graviton Research Capital', ats: 'greenhouse', token: 'gravitonresearchcapital', industry: 'quant' },
  { name: 'AlphaGrep Securities', ats: 'greenhouse', token: 'alphagrepsecurities', industry: 'quant' },
  { name: 'NK Securities Research', ats: 'greenhouse', token: 'nksecuritiesresearch', industry: 'quant' },
  { name: 'Da Vinci Derivatives', ats: 'greenhouse', token: 'davinciderivatives', industry: 'quant' },
  { name: 'Flow Traders', ats: 'greenhouse', token: 'flowtraders', industry: 'quant' },
  { name: 'Five Rings', ats: 'greenhouse', token: 'fiveringsllc', industry: 'quant' },
  { name: 'Squarepoint Capital', ats: 'greenhouse', token: 'squarepointcapital', industry: 'quant' },
  { name: 'Point72', ats: 'greenhouse', token: 'point72', industry: 'quant' },
  { name: 'AQR Capital Management', ats: 'greenhouse', token: 'aqr', industry: 'quant' },
  { name: 'WorldQuant', ats: 'greenhouse', token: 'worldquant', industry: 'quant' },
  { name: 'Qube Research & Technologies', ats: 'greenhouse', token: 'quberesearchandtechnologies', industry: 'quant' },
  { name: 'Virtu Financial', ats: 'greenhouse', token: 'virtu', industry: 'quant' },
  { name: 'DRW', ats: 'greenhouse', token: 'drweng', industry: 'quant' },
  { name: 'XTX Markets', ats: 'greenhouse', token: 'xtxmarketstechnologies', industry: 'quant' },
  // AI Labs
  { name: 'OpenAI', ats: 'ashby', token: 'openai', industry: 'tech' },
  { name: 'Anthropic', ats: 'greenhouse', token: 'anthropic', industry: 'tech' },
  { name: 'Perplexity', ats: 'ashby', token: 'perplexity', industry: 'tech' },
  { name: 'Scale AI', ats: 'greenhouse', token: 'scaleai', industry: 'tech' },
  { name: 'Cohere', ats: 'ashby', token: 'cohere', industry: 'tech' },
  { name: 'Together AI', ats: 'greenhouse', token: 'togetherai', industry: 'tech' },
  { name: 'Fireworks AI', ats: 'ashby', token: 'fireworks', industry: 'tech' },
  { name: 'Baseten', ats: 'ashby', token: 'baseten', industry: 'tech' },
  { name: 'Modal', ats: 'ashby', token: 'modal', industry: 'tech' },
  { name: 'RunPod', ats: 'ashby', token: 'runpod', industry: 'tech' },
  { name: 'Thinking Machines Lab', ats: 'ashby', token: 'thinkingmachines', industry: 'tech' },
  { name: 'Midjourney', ats: 'ashby', token: 'midjourney', industry: 'tech' },
  { name: 'Magic', ats: 'ashby', token: 'magic', industry: 'tech' },
  { name: 'Cognition', ats: 'ashby', token: 'cognition', industry: 'tech' },
  { name: 'Sierra', ats: 'ashby', token: 'sierra', industry: 'tech' },
  { name: 'Harvey', ats: 'ashby', token: 'harvey', industry: 'tech' },
  { name: 'Decagon', ats: 'ashby', token: 'decagon', industry: 'tech' },
  { name: 'Mercor', ats: 'ashby', token: 'mercor', industry: 'tech' },
  { name: 'LangChain', ats: 'ashby', token: 'langchain', industry: 'tech' },
  { name: 'ElevenLabs', ats: 'ashby', token: 'elevenlabs', industry: 'tech' },
  { name: 'Sarvam AI', ats: 'ashby', token: 'sarvam', industry: 'tech' },
  { name: 'CoreWeave', ats: 'greenhouse', token: 'coreweave', industry: 'tech' },
  // Big Tech / High-Bar Product
  { name: 'Databricks', ats: 'greenhouse', token: 'databricks', industry: 'tech' },
  { name: 'Snowflake', ats: 'ashby', token: 'snowflake', industry: 'tech' },
  { name: 'Confluent', ats: 'ashby', token: 'confluent', industry: 'tech' },
  { name: 'Cloudflare', ats: 'greenhouse', token: 'cloudflare', industry: 'tech' },
  { name: 'Airbnb', ats: 'greenhouse', token: 'airbnb', industry: 'tech' },
  { name: 'Coinbase', ats: 'greenhouse', token: 'coinbase', industry: 'fintech' },
  { name: 'Robinhood', ats: 'greenhouse', token: 'robinhood', industry: 'fintech' },
  { name: 'Figma', ats: 'greenhouse', token: 'figma', industry: 'tech' },
  { name: 'Notion', ats: 'ashby', token: 'notion', industry: 'tech' },
  { name: 'Palantir', ats: 'lever', token: 'palantir', industry: 'tech' },
  { name: 'Datadog', ats: 'greenhouse', token: 'datadog', industry: 'tech' },
  { name: 'MongoDB', ats: 'greenhouse', token: 'mongodb', industry: 'tech' },
  { name: 'Elastic', ats: 'greenhouse', token: 'elastic', industry: 'tech' },
  { name: 'GitLab', ats: 'greenhouse', token: 'gitlab', industry: 'tech' },
  { name: 'Rubrik', ats: 'greenhouse', token: 'rubrik', industry: 'tech' },
  { name: 'Glean', ats: 'greenhouse', token: 'gleanwork', industry: 'tech' },
  { name: 'Vercel', ats: 'greenhouse', token: 'vercel', industry: 'tech' },
  { name: 'Supabase', ats: 'ashby', token: 'supabase', industry: 'tech' },
  { name: 'Linear', ats: 'ashby', token: 'linear', industry: 'tech' },
  { name: 'ClickHouse', ats: 'ashby', token: 'clickhouse', industry: 'tech' },
  { name: 'Ramp', ats: 'ashby', token: 'ramp', industry: 'fintech' },
  { name: 'Brex', ats: 'greenhouse', token: 'brex', industry: 'fintech' },
  { name: 'Chime', ats: 'greenhouse', token: 'chime', industry: 'fintech' },
  // Top India Product
  { name: 'Razorpay', ats: 'greenhouse', token: 'razorpaysoftwareprivatelimited', industry: 'fintech' },
  { name: 'Groww', ats: 'greenhouse', token: 'groww', industry: 'fintech' },
  { name: 'InMobi', ats: 'greenhouse', token: 'inmobi', industry: 'tech' },
  { name: 'CRED', ats: 'lever', token: 'cred', industry: 'fintech' },
  { name: 'Meesho', ats: 'lever', token: 'meesho', industry: 'tech' },
  { name: 'Paytm', ats: 'lever', token: 'paytm', industry: 'fintech' },
];

const AMAZON_QUERIES = [
  { label: 'sde', q: 'Software Development Engineer' },
  { label: 'sde_short', q: 'SDE' },
  { label: 'data_eng', q: 'Data Engineer' },
  { label: 'ml', q: 'Machine Learning' },
  { label: 'applied_sci', q: 'Applied Scientist' },
  { label: 'sysde', q: 'System Development Engineer' },
  { label: 'bi_eng', q: 'Business Intelligence Engineer' },
];

function canonicalKey(rawUrl: string): string {
  const s = String(rawUrl || '').trim();
  const amz = s.match(/amazon\.jobs\/(?:[a-z]{2}\/)?jobs\/(\d+)/i);
  if (amz) return `amazon:${amz[1]}`;
  const gh = s.match(/(?:greenhouse\.io\/[^/]+\/jobs\/|[?&](?:token|gh_jid)=)(\d{5,})/i);
  if (gh && /greenhouse\.io/i.test(s)) return `gh:${gh[1]}`;
  const ash = s.match(/ashbyhq\.com\/([^/]+)\/([0-9a-f-]{36})/i);
  if (ash) return `ashby:${ash[1].toLowerCase()}:${ash[2].toLowerCase()}`;
  const lev = s.match(/lever\.co\/([^/]+)\/([0-9a-f-]{36})/i);
  if (lev) return `lever:${lev[1].toLowerCase()}:${lev[2].toLowerCase()}`;
  return s.replace(/\/+$/, '').toLowerCase();
}

function normCoTitle(company: string, title: string): string {
  const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return `${norm(company)}|${norm(title)}`;
}

function isTooOld(postedAt: string): boolean {
  if (!postedAt) return false;
  const ms = Date.parse(postedAt);
  if (!Number.isFinite(ms)) return false;
  return (Date.now() - ms) > MAX_AGE_DAYS * 86400_000;
}

function stripHtml(html: string): string {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, ' | ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function yearsMentionedInBq(text: string): number | null {
  const matches = [...String(text || '').matchAll(/(\d+)\+\s*years?\s+of\s+(?:non-internship\s+)?(?:professional\s+)?(?:software|data|engineering|ml|machine|analytics|programming)/gi)];
  if (matches.length === 0) return null;
  return Math.max(...matches.map((m) => Number(m[1])));
}

async function fetchJsonSafe(url: string, headers: Record<string, string> = {}, timeoutMs = 8000): Promise<any | null> {
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json', ...headers },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return null;
    const text = await r.text();
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function checkBoardLive(b: BoardSpec): Promise<number> {
  if (b.ats === 'greenhouse') {
    const d = await fetchJsonSafe(`https://boards-api.greenhouse.io/v1/boards/${b.token}/jobs?content=false`);
    return Array.isArray(d?.jobs) ? d.jobs.length : 0;
  }
  if (b.ats === 'ashby') {
    const d = await fetchJsonSafe(`https://api.ashbyhq.com/posting-api/job-board/${b.token}`);
    return Array.isArray(d?.jobs) ? d.jobs.length : 0;
  }
  if (b.ats === 'lever') {
    const d = await fetchJsonSafe(`https://api.lever.co/v0/postings/${b.token}?mode=json&limit=5`);
    return Array.isArray(d) ? d.length : 0;
  }
  if (b.ats === 'eightfold' && b.site) {
    const d = await fetchJsonSafe(`https://${b.token}/api/apply/v2/jobs?domain=${encodeURIComponent(b.site)}&location=India&start=0&num=10`);
    return Number(d?.count || (Array.isArray(d?.positions) ? d.positions.length : 0));
  }
  if (b.ats === 'smartrecruiters') {
    const d = await fetchJsonSafe(`https://api.smartrecruiters.com/v1/companies/${b.token}/postings?limit=5`);
    return Number(d?.totalFound || (Array.isArray(d?.content) ? d.content.length : 0));
  }
  return 0;
}

async function fetchFastBoard(b: BoardSpec): Promise<RawPosting[]> {
  if (b.ats === 'greenhouse') {
    const d = await fetchJsonSafe(`https://boards-api.greenhouse.io/v1/boards/${b.token}/jobs?content=false`);
    return (d?.jobs || []).map((j: any) => ({
      source: `tier1:${b.industry}:gh:${b.token}`,
      company: b.name,
      title: String(j.title || ''),
      location: String(j.location?.name || ''),
      url: j.id
        ? `https://boards${/\.eu\.greenhouse\.io/i.test(String(j.absolute_url || '')) ? '.eu' : ''}.greenhouse.io/${b.token}/jobs/${j.id}`
        : String(j.absolute_url || ''),
      postedAt: String(j.updated_at || ''),
      externalId: String(j.id || ''),
    }));
  }
  if (b.ats === 'ashby') {
    const d = await fetchJsonSafe(`https://api.ashbyhq.com/posting-api/job-board/${b.token}`);
    return (d?.jobs || []).map((j: any) => ({
      source: `tier1:${b.industry}:ashby:${b.token}`,
      company: b.name,
      title: String(j.title || ''),
      location: String(j.location || j.locationName || ''),
      url: String(j.jobUrl || j.applyUrl || ''),
      postedAt: String(j.publishedAt || ''),
      externalId: String(j.id || ''),
    }));
  }
  if (b.ats === 'lever') {
    const d = await fetchJsonSafe(`https://api.lever.co/v0/postings/${b.token}?mode=json`);
    return (Array.isArray(d) ? d : []).map((j: any) => ({
      source: `tier1:${b.industry}:lever:${b.token}`,
      company: b.name,
      title: String(j.text || ''),
      location: String(j.categories?.location || ''),
      url: String(j.hostedUrl || j.applyUrl || ''),
      postedAt: j.createdAt ? new Date(j.createdAt).toISOString() : '',
      externalId: String(j.id || ''),
    }));
  }
  return [];
}

async function fetchAmazonIndia(): Promise<RawPosting[]> {
  const seen = new Set<string>();
  const out: RawPosting[] = [];
  for (const { label, q } of AMAZON_QUERIES) {
    for (let page = 0; page < 2; page++) {
      const url = `https://www.amazon.jobs/en/search.json?base_query=${encodeURIComponent(q)}&country=IND&result_limit=100&offset=${page * 100}&sort=recent`;
      // Accept-Encoding: identity avoids Node/undici's chunked-gzip truncation at ~1022 bytes on amazon.jobs.
      const d = await fetchJsonSafe(url, { 'Accept-Encoding': 'identity' }, 12000);
      const jobs = Array.isArray(d?.jobs) ? d.jobs : [];
      if (jobs.length === 0) break;
      for (const j of jobs) {
        const id = String(j.id_icims || '').trim();
        if (!id || seen.has(id) || j.is_manager === 1) continue;
        seen.add(id);
        out.push({
          source: `amazon_india:${label}`,
          company: 'Amazon',
          title: String(j.title || ''),
          location: String(j.normalized_location || j.location || [j.city, j.country_code].filter(Boolean).join(', ')),
          url: `https://www.amazon.jobs${j.job_path}`,
          postedAt: String(j.posted_date || ''),
          externalId: id,
          qualifications: stripHtml(j.basic_qualifications || '').slice(0, 600),
          isIntern: j.is_intern === 1,
          universityJob: j.university_job === 1,
        });
      }
      if ((page + 1) * 100 >= Number(d?.hits || 0)) break;
    }
  }
  return out;
}

async function fetchManualProprietaryIndia(): Promise<RawPosting[]> {
  const out: RawPosting[] = [];

  // 1. Rippling public ATS JSON API (India)
  const rip = await fetchJsonSafe('https://api.rippling.com/platform/api/ats/v1/board/rippling/jobs', {}, 10000);
  if (Array.isArray(rip)) {
    for (const j of rip) {
      const loc = String(j.workLocation?.label || j.workLocation?.id || '');
      if (!/india|bengaluru|bangalore|hyderabad|mumbai|pune|delhi|gurugram|noida|chennai/i.test(loc)) continue;
      out.push({
        source: 'manual_rippling',
        company: 'Rippling',
        title: String(j.name || ''),
        location: loc,
        url: String(j.url || ''),
        postedAt: String(j.createdOn || ''),
      });
    }
  }

  // 2. Millennium Eightfold (India)
  for (let start = 0; start < 40; start += 10) {
    const d = await fetchJsonSafe(`https://mlp.eightfold.ai/api/apply/v2/jobs?domain=mlp.com&location=India&start=${start}&num=10`, {}, 10000);
    const pos = Array.isArray(d?.positions) ? d.positions : [];
    if (pos.length === 0) break;
    for (const p of pos) {
      out.push({
        source: 'manual_millennium_eightfold',
        company: 'Millennium Management',
        title: String(p.name || ''),
        location: String(p.location || ''),
        url: String(p.canonicalPositionUrl || ''),
        postedAt: p.t_create ? new Date(p.t_create * 1000).toISOString() : '',
      });
    }
    if (start + 10 >= Number(d?.count || 0)) break;
  }

  // 3. Microsoft PCSX (gentle 2-page India software sweep)
  for (const start of [0, 10]) {
    const d = await fetchJsonSafe(
      `https://apply.careers.microsoft.com/api/pcsx/search?domain=microsoft.com&query=software+engineer&location=India&start=${start}&sort_by=timestamp`,
      {},
      10000,
    );
    const pos = Array.isArray(d?.data?.positions) ? d.data.positions : [];
    if (pos.length === 0) break;
    for (const p of pos) {
      const locs = Array.isArray(p.locations) ? p.locations.join(', ') : String(p.location || '');
      const u = String(p.positionUrl || '');
      out.push({
        source: 'manual_microsoft_pcsx',
        company: 'Microsoft',
        title: String(p.name || ''),
        location: locs,
        url: u.startsWith('http') ? u : `https://apply.careers.microsoft.com${u}`,
        postedAt: p.postedTs ? new Date(p.postedTs * 1000).toISOString() : '',
      });
    }
  }

  // 4. Netflix Eightfold (India)
  const nf = await fetchJsonSafe('https://explore.jobs.netflix.net/api/apply/v2/jobs?domain=netflix.com&query=software&location=India&start=0&num=10', {}, 10000);
  for (const p of Array.isArray(nf?.positions) ? nf.positions : []) {
    out.push({
      source: 'manual_netflix_eightfold',
      company: 'Netflix',
      title: String(p.name || ''),
      location: String(p.location || ''),
      url: String(p.canonicalPositionUrl || ''),
      postedAt: p.t_create ? new Date(p.t_create * 1000).toISOString() : '',
    });
  }

  // 5. Quadeye (reverse-engineered Zoho Recruit proxy API)
  const qe = await fetchJsonSafe('https://www.quadeye.com/api/zoho-recruit/job-openings', {}, 10000);
  for (const j of Array.isArray(qe?.data) ? qe.data : []) {
    const city = String(j.City || '').trim();
    const loc = /new york|london|chicago|singapore/i.test(city) ? city : (city ? `${city}, India` : 'Gurugram, India');
    const needsJee = Array.isArray(j.questions) && j.questions.some((q: any) => /jee\s*advanced|departmental\s*rank/i.test(String(q?.label || '')));
    out.push({
      source: needsJee ? 'manual_quadeye_zoho_jee_gate' : 'manual_quadeye_zoho_direct',
      company: 'Quadeye',
      title: String(j.Posting_Title || ''),
      location: loc,
      url: `https://www.quadeye.com/jobs`,
      postedAt: '',
      externalId: String(j.id || ''),
      isIntern: /intern/i.test(String(j.Job_Type || j.Posting_Title || '')),
      universityJob: Boolean(j.Fresher),
    });
  }

  // 6. PhonePe (reverse-engineered Apollo JSON -> direct SmartRecruiters URLs)
  const pp = await fetchJsonSafe('https://www.phonepe.com/apollo/job-postings/latest.json', {}, 10000);
  for (const j of Array.isArray(pp?.results) ? pp.results : []) {
    const loc = String(j.location || 'India').trim();
    out.push({
      source: 'manual_phonepe_sr',
      company: 'PhonePe',
      title: String(j.title || ''),
      location: /india/i.test(loc) ? loc : `${loc}, India`,
      url: String(j.applyUrl || ''),
      postedAt: String(j.updatedAt || ''),
    });
  }

  // 7. Google Careers India (SSR HTML structured [jobId, title] pairs)
  try {
    const r = await fetch(
      'https://www.google.com/about/careers/applications/jobs/results/?location=India&q=Software%20Engineer',
      { headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' }, signal: AbortSignal.timeout(10000) },
    );
    if (r.ok) {
      const html = await r.text();
      const seenGoogle = new Set<string>();
      for (const m of html.matchAll(/\["(\d{10,})","([^"]{5,120})"/g)) {
        const [, jid, ttl] = m;
        if (!jid || !ttl || seenGoogle.has(jid)) continue;
        seenGoogle.add(jid);
        out.push({
          source: 'manual_google_ssr',
          company: 'Google',
          title: ttl,
          location: 'India',
          url: `https://www.google.com/about/careers/applications/jobs/results/${jid}`,
          postedAt: '',
          externalId: jid,
        });
      }
    }
  } catch {}

  // 8. Citadel & Citadel Securities (SSR HTML /careers/details/<slug>)
  for (const [company, base, url] of [
    ['Citadel', 'https://www.citadel.com', 'https://www.citadel.com/careers/open-opportunities/'],
    ['Citadel Securities', 'https://www.citadelsecurities.com', 'https://www.citadelsecurities.com/careers/open-opportunities/'],
  ] as const) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' }, signal: AbortSignal.timeout(10000) });
      if (!r.ok) continue;
      const html = await r.text();
      const seenSlug = new Set<string>();
      for (const m of html.matchAll(/\/careers\/details\/([a-z0-9-]{4,100})/g)) {
        const slug = m[1];
        if (!slug || seenSlug.has(slug)) continue;
        seenSlug.add(slug);
        if (!/(?:software|engineer|developer|quant|data|machine|ai|ml|python|cloud|platform|intern|grad)/i.test(slug)) continue;
        if (/(?:new-york|london|chicago|dublin|zurich|hong-kong|singapore|greenwich|miami|houston|boston)/i.test(slug)) continue;
        const prettyTitle = slug.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
        out.push({
          source: 'manual_citadel_ssr',
          company,
          title: prettyTitle,
          location: 'Global/Check Portal',
          url: `${base}/careers/details/${slug}`,
          postedAt: '',
        });
      }
    } catch {}
  }

  // 9. D.E. Shaw India (Next.js __NEXT_DATA__.props.pageProps.regularJobs)
  try {
    const r = await fetch('https://www.deshawindia.com/careers', {
      headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' },
      signal: AbortSignal.timeout(12000),
    });
    if (r.ok) {
      const html = await r.text();
      const ndM = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
      if (ndM?.[1]) {
        const nd = JSON.parse(ndM[1]);
        const rJobs = Array.isArray(nd?.props?.pageProps?.regularJobs) ? nd.props.pageProps.regularJobs : [];
        for (const j of rJobs) {
          const ttl = String(j.displayName || j.data?.displayName || '').trim();
          const slug = String(j.data?.jobUrl || '').trim();
          if (!ttl || !slug) continue;
          const locs = (Array.isArray(j.office) ? j.office : j.data?.jobMetadata?.jobLocations || [])
            .map((o: any) => String(o?.name || '').trim())
            .filter(Boolean);
          out.push({
            source: 'manual_deshaw_india',
            company: 'D. E. Shaw India',
            title: ttl,
            location: locs.length ? `${locs.join(', ')}, India` : 'India',
            url: `https://www.deshawindia.com/careers/${slug}`,
            postedAt: '',
            externalId: String(j.id || ''),
          });
        }
      }
    }
  } catch {}

  // 10. Goldman Sachs (reverse-engineered public GraphQL https://api-higher.gs.com/gateway/api/v1/graphql)
  try {
    const gsQuery = `query GetRoles($searchQueryInput: RoleSearchQueryInput!) {
      roleSearch(searchQueryInput: $searchQueryInput) {
        totalCount
        items {
          roleId
          corporateTitle
          jobTitle
          jobFunction
          locations { primary state country city }
          division
          jobType { code description }
        }
      }
    }`;
    const r = await fetch('https://api-higher.gs.com/gateway/api/v1/graphql', {
      method: 'POST',
      headers: {
        'User-Agent': BROWSER_UA,
        'Content-Type': 'application/json',
        Origin: 'https://higher.gs.com',
        Referer: 'https://higher.gs.com/',
      },
      body: JSON.stringify({
        operationName: 'GetRoles',
        variables: {
          searchQueryInput: {
            page: { pageSize: 50, pageNumber: 0 },
            sort: { sortStrategy: 'RELEVANCE', sortOrder: 'DESC' },
            filters: [{ filterCategoryType: 'LOCATION', filters: [{ filter: 'India' }] }],
            experiences: ['EARLY_CAREER', 'PROFESSIONAL'],
          },
        },
        query: gsQuery,
      }),
      signal: AbortSignal.timeout(12000),
    });
    if (r.ok) {
      const gsData: any = await r.json();
      for (const it of gsData?.data?.roleSearch?.items || []) {
        const rid = String(it.roleId || '').trim();
        const ttl = String(it.jobTitle || '').trim();
        if (!rid || !ttl) continue;
        const locs = Array.isArray(it.locations)
          ? it.locations.map((l: any) => [l?.city, l?.country].filter(Boolean).join(', ')).filter(Boolean)
          : ['India'];
        const cleanId = rid.replace(/_GS_.*$/, '');
        out.push({
          source: 'manual_goldman_graphql',
          company: 'Goldman Sachs',
          title: ttl,
          location: locs.join('; ') || 'India',
          url: `https://higher.gs.com/roles/${cleanId}`,
          postedAt: '',
          externalId: rid,
          isIntern: /intern|summer analyst/i.test(ttl),
        });
      }
    }
  } catch {}

  // 11. Two Sigma (Avature public SSR /careers/OpenRoles & /careers/InternshipsAndEarlyCareers)
  for (const tsUrl of [
    'https://careers.twosigma.com/careers/OpenRoles',
    'https://careers.twosigma.com/careers/InternshipsAndEarlyCareers',
  ]) {
    try {
      const r = await fetch(tsUrl, { headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' }, signal: AbortSignal.timeout(10000) });
      if (!r.ok) continue;
      const html = await r.text();
      const seenTs = new Set<string>();
      for (const m of html.matchAll(/https:\/\/careers\.twosigma\.com\/careers\/JobDetail\/([a-zA-Z0-9-]+)\/(\d+)/g)) {
        const [, slug, jid] = m;
        if (!slug || !jid || seenTs.has(jid)) continue;
        seenTs.add(jid);
        const pretty = slug.replace(/-/g, ' ').trim();
        out.push({
          source: 'manual_twosigma_avature',
          company: 'Two Sigma',
          title: pretty,
          location: /London|New-York|Houston|Shanghai|Tokyo/i.test(slug) ? slug.split('-').slice(0, 3).join(' ') : 'Global/Check Portal',
          url: `https://careers.twosigma.com/careers/JobDetail/${slug}/${jid}`,
          postedAt: '',
          externalId: jid,
          isIntern: /intern/i.test(slug),
        });
      }
    } catch {}
  }

  // 12. Balyasny Asset Management (Workday CXS public JSON; handles 429 cleanly)
  try {
    const r = await fetch('https://bamlp.wd5.myworkdayjobs.com/wday/cxs/bamlp/Balyasny/jobs', {
      method: 'POST',
      headers: { 'User-Agent': BROWSER_UA, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ appliedFacets: {}, limit: 20, offset: 0, searchText: '' }),
      signal: AbortSignal.timeout(10000),
    });
    if (r.ok) {
      const bj: any = await r.json();
      for (const p of bj?.jobPostings || []) {
        if (!p?.externalPath || !p?.title) continue;
        out.push({
          source: 'manual_balyasny_workday',
          company: 'Balyasny',
          title: String(p.title),
          location: String(p.locationsText || 'Global/Check Portal'),
          url: `https://bamlp.wd5.myworkdayjobs.com/Balyasny${p.externalPath}`,
          postedAt: String(p.postedOn || ''),
        });
      }
    }
  } catch {}

  return out;
}

export async function runAmazonQuantHarvest({
  addBoards = false,
  applyDb = false,
  dbPath = 'state/autoapply/portal-review/queue.sqlite',
  companiesPath = 'companies.json',
} = {}) {
  const verifiedAdded: string[] = [];
  let companiesBefore = 0;
  let companiesAfter = 0;

  // 1. Verify & add missing Tier-1 boards to companies.json
  if (fs.existsSync(companiesPath)) {
    const raw = JSON.parse(fs.readFileSync(companiesPath, 'utf8'));
    const isWrapper = !Array.isArray(raw) && Array.isArray(raw?.companies);
    const list: any[] = isWrapper ? raw.companies : raw;
    companiesBefore = list.length;
    const existing = new Set(list.map((c) => `${String(c.ats || '').toLowerCase()}:${String(c.token || '').toLowerCase()}`));

    for (const b of MISSING_TIER1_BOARDS) {
      const key = `${b.ats}:${b.token.toLowerCase()}`;
      if (existing.has(key)) continue;
      const liveCount = await checkBoardLive(b);
      if (liveCount > 0) {
        verifiedAdded.push(`${key} (${liveCount})`);
        if (addBoards) {
          const entry: Record<string, any> = {
            name: b.name,
            ats: b.ats,
            industry: b.industry,
            source: 'curated',
            token: b.token,
          };
          if (b.site) entry.site = b.site;
          list.push(entry);
          existing.add(key);
        }
      }
    }
    companiesAfter = list.length;
    if (addBoards && verifiedAdded.length > 0) {
      fs.writeFileSync(companiesPath, JSON.stringify(isWrapper ? { ...raw, companies: list } : list, null, 2));
    }
  }

  // 2. Pull fast-ATS Tier-1 boards
  const fastPostings: RawPosting[] = [];
  for (let i = 0; i < TIER1_FAST_BOARDS.length; i += 10) {
    const batch = TIER1_FAST_BOARDS.slice(i, i + 10);
    const results = await Promise.all(batch.map((b) => fetchFastBoard(b)));
    for (const arr of results) fastPostings.push(...arr);
  }

  const fastRejected: Record<string, number> = {};
  const fastSeen = new Set<string>();
  const fastCandidates: Array<RawPosting & { priorityBonus: number; ats: string }> = [];
  for (const job of fastPostings) {
    const unwrapped = unwrapDirectAtsApplicationUrl(job.url).trim();
    if (!isSupportedDirectAtsJobUrl(unwrapped)) {
      fastRejected.unsupported_ats = (fastRejected.unsupported_ats || 0) + 1;
      continue;
    }
    if (isTooOld(job.postedAt)) {
      fastRejected.stale = (fastRejected.stale || 0) + 1;
      continue;
    }
    const fit = evaluateCandidateJobFit({
      company: job.company,
      title: job.title,
      location: job.location,
      url: unwrapped,
      allowPlainRemote: false,
    });
    if (!fit.allowed) {
      const r = String(fit.reason || 'fit_rejected').split(':')[0] || 'fit_rejected';
      fastRejected[r] = (fastRejected[r] || 0) + 1;
      continue;
    }
    const k = canonicalKey(unwrapped);
    if (fastSeen.has(k)) continue;
    fastSeen.add(k);
    const ats = /greenhouse\.io/i.test(unwrapped) ? 'greenhouse' : /ashbyhq\.com/i.test(unwrapped) ? 'ashby' : 'lever';
    fastCandidates.push({ ...job, url: unwrapped, ats, priorityBonus: (fit.priorityBonus || 0) + 50 });
  }

  let fastMatched = fastCandidates;
  if (fastCandidates.length > 0) {
    try {
      const verdicts = await classifyJobTitlesBatch(
        fastCandidates.map((m) => m.title),
        { offlineOnly: process.env.AUTOAPPLY_SEMANTIC_OFFLINE === '1' },
      );
      fastMatched = fastCandidates.filter((_, i) => {
        if (verdicts[i] && verdicts[i].keep === false) {
          fastRejected.semantic_reject = (fastRejected.semantic_reject || 0) + 1;
          return false;
        }
        return true;
      });
    } catch {}
  }

  // 3. Pull Amazon India (targeted tech queries, login-walled manual lane)
  const amazonRaw = await fetchAmazonIndia();
  const amazonFiltered: Array<RawPosting & { minYears: number | null; score: number }> = [];
  const amazonRejected: Record<string, number> = {};
  for (const job of amazonRaw) {
    const fit = evaluateCandidateJobFit({
      company: 'Amazon',
      title: job.title,
      location: job.location,
      url: job.url,
      allowPlainRemote: false,
    });
    if (!fit.allowed) {
      const r = String(fit.reason || 'fit_rejected').split(':')[0] || 'fit_rejected';
      amazonRejected[r] = (amazonRejected[r] || 0) + 1;
      continue;
    }
    const minYears = yearsMentionedInBq(job.qualifications || '');
    // Skip clearly 4+ year non-grad roles from the top shortlist (still keep null / 0-3 yrs / intern / university).
    if (minYears !== null && minYears >= 5 && !job.isIntern && !job.universityJob) {
      amazonRejected.senior_yoe_5plus = (amazonRejected.senior_yoe_5plus || 0) + 1;
      continue;
    }
    let score = 0;
    if (job.universityJob || job.isIntern || /\b(?:i|1|intern|graduate|university|new grad)\b/i.test(job.title)) score += 30;
    if (/bengaluru|bangalore|karnataka/i.test(job.location)) score += 20;
    if (minYears !== null && minYears <= 2) score += 20;
    else if (minYears === null) score += 10;
    if (/software dev|sde|machine learning|applied scientist|data engineer|ai\b/i.test(job.title)) score += 15;
    amazonFiltered.push({ ...job, minYears, score });
  }
  amazonFiltered.sort((a, b) => b.score - a.score || b.postedAt.localeCompare(a.postedAt));

  // 4. Pull proprietary manual India feeds (Rippling, Millennium, Microsoft, Netflix)
  const manualRaw = await fetchManualProprietaryIndia();
  const manualFiltered = manualRaw.filter((job) => {
    if (job.source === 'manual_citadel_ssr') return !/(?:senior|staff|principal|lead|director|manager|head of|vp|trader|phd)/i.test(job.title);
    const fit = evaluateCandidateJobFit({
      company: job.company,
      title: job.title,
      location: job.location,
      url: job.url,
      allowPlainRemote: false,
    });
    return fit.allowed;
  });

  // 5. DB dedup + insert (fast-ATS -> queued; Amazon -> paused_for_review MANUAL_AMAZON_LOGIN)
  let fastInserted = 0;
  let fastDup = 0;
  let amazonInserted = 0;
  let amazonDup = 0;
  const freshAmazonShortlist: typeof amazonFiltered = [];

  if (fs.existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath, { readOnly: !applyDb });
    db.exec('PRAGMA busy_timeout = 30000;');
    const runWithRetry = <T>(fn: () => T, tries = 5): T => {
      for (let i = 0; i < tries; i++) {
        try { return fn(); } catch (err: any) {
          if (i === tries - 1 || !/locked|busy/i.test(String(err?.message || err))) throw err;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000 * (i + 1));
        }
      }
      throw new Error('unreachable');
    };
    try {
      const existingKeys = new Set<string>();
      const existingUrls = new Set<string>();
      const appliedCoTitles = new Set<string>();
      const rows = runWithRetry(() => db.prepare(`SELECT canonical_key, normalized_url, status, payload FROM applications`).all() as Array<any>);
      for (const r of rows) {
        if (r.canonical_key) existingKeys.add(String(r.canonical_key).toLowerCase());
        if (r.normalized_url) {
          const nu = String(r.normalized_url).trim();
          existingUrls.add(nu.toLowerCase());
          existingKeys.add(canonicalKey(nu).toLowerCase());
        }
        if (r.status === 'applied' || r.status === 'paused_for_review' || r.status === 'queued') {
          try {
            const p = JSON.parse(r.payload || '{}');
            const ct = normCoTitle(String(p.company || ''), String(p.title || ''));
            if (ct.length > 3) appliedCoTitles.add(ct);
          } catch {}
        }
      }

      const insertStmt = applyDb
        ? db.prepare(`
            INSERT OR IGNORE INTO applications
              (candidate_id, id, canonical_key, normalized_url, status, payload, owner, expires, last_error)
            VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)
          `)
        : null;

      for (const job of fastMatched) {
        const k = canonicalKey(job.url).toLowerCase();
        const ct = normCoTitle(job.company, job.title);
        if (existingKeys.has(k) || existingUrls.has(job.url.toLowerCase()) || appliedCoTitles.has(ct)) {
          fastDup++;
          continue;
        }
        if (insertStmt) {
          const id = `tier1_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
          const payload = JSON.stringify({
            id,
            company: job.company,
            title: job.title,
            location: job.location,
            url: job.url,
            ats: job.ats,
            source: job.source,
            priorityBonus: job.priorityBonus,
            queuedAt: new Date().toISOString(),
            postedAt: job.postedAt || undefined,
          });
          const res = runWithRetry(() => insertStmt.run('default', id, k, job.url, 'queued', payload, ''));
          if (Number(res.changes) > 0) {
            fastInserted++;
            existingKeys.add(k);
            existingUrls.add(job.url.toLowerCase());
            appliedCoTitles.add(ct);
          }
        } else {
          fastInserted++;
        }
      }

      for (const job of amazonFiltered) {
        const k = canonicalKey(job.url).toLowerCase();
        const alreadyInDb = existingKeys.has(k) || existingUrls.has(job.url.toLowerCase());
        if (alreadyInDb) {
          amazonDup++;
          continue;
        }
        freshAmazonShortlist.push(job);
        if (insertStmt) {
          const id = `amz_${job.externalId || crypto.randomBytes(4).toString('hex')}`;
          const payload = JSON.stringify({
            id,
            company: 'Amazon',
            title: job.title,
            location: job.location,
            url: job.url,
            ats: 'amazon',
            source: job.source,
            requiresLogin: true,
            track: 'amazon_manual',
            minYearsMentioned: job.minYears,
            queuedAt: new Date().toISOString(),
            postedAt: job.postedAt || undefined,
          });
          const res = runWithRetry(() => insertStmt.run('default', id, k, job.url, 'paused_for_review', payload, 'MANUAL_AMAZON_LOGIN'));
          if (Number(res.changes) > 0) {
            amazonInserted++;
            existingKeys.add(k);
            existingUrls.add(job.url.toLowerCase());
          }
        }
      }
    } finally {
      db.close();
    }
  }

  // 6. Export manual shortlists cleanly (zero PII)
  const outDir = path.resolve('out/manual-cu');
  fs.mkdirSync(outDir, { recursive: true });
  const amazonListPath = path.join(outDir, 'amazon-india-shortlist.json');
  const amazonMdPath = path.join(outDir, 'amazon-india-shortlist.md');
  const manualListPath = path.join(outDir, 'faang-quant-manual-shortlist.json');

  const amazonExport = (freshAmazonShortlist.length > 0 ? freshAmazonShortlist : amazonFiltered).slice(0, 60);
  fs.writeFileSync(amazonListPath, JSON.stringify({
    generatedAt: new Date().toISOString(),
    totalRaw: amazonRaw.length,
    totalFit: amazonFiltered.length,
    freshNotInDb: freshAmazonShortlist.length,
    jobs: amazonExport,
  }, null, 2));

  const mdLines = [
    '# Amazon India Shortlist (Manual Login Required)',
    '',
    `Generated: ${new Date().toISOString()}`,
    `Raw pulled: ${amazonRaw.length} | Fit (<5 YoE / intern / grad / SDE-DE-ML-AS): ${amazonFiltered.length} | New (not in DB): ${freshAmazonShortlist.length}`,
    '',
    'Open top roles in your logged-in Chrome profile:',
    '```powershell',
    'powershell -NoProfile -ExecutionPolicy Bypass -File D:\\Jobscraper-next\\scripts\\open-amazon-shortlist.ps1 -Top 5',
    '```',
    '',
    '| # | Score | YoE | Title | Location | Posted | URL |',
    '|---|-------|-----|-------|----------|--------|-----|',
    ...amazonExport.slice(0, 30).map((j, i) =>
      `| ${i + 1} | ${j.score} | ${j.minYears ?? '?'} | ${j.title.replace(/\|/g, '/')} | ${j.location.replace(/\|/g, '/')} | ${j.postedAt} | ${j.url} |`,
    ),
    '',
  ];
  fs.writeFileSync(amazonMdPath, mdLines.join('\n'), 'utf8');

  fs.writeFileSync(manualListPath, JSON.stringify({
    generatedAt: new Date().toISOString(),
    totalRaw: manualRaw.length,
    totalFit: manualFiltered.length,
    jobs: manualFiltered,
  }, null, 2));

  const manualMdPath = path.join(outDir, 'faang-quant-manual-shortlist.md');
  const manualMd = [
    '# FAANG / Quant / Proprietary India Shortlist (Reverse-Engineered Public Feeds)',
    '',
    `Generated: ${new Date().toISOString()}`,
    `Raw pulled: ${manualRaw.length} | Fit: ${manualFiltered.length}`,
    '',
    'Sources: Quadeye (`/api/zoho-recruit/job-openings`), PhonePe (`/apollo/job-postings/latest.json` -> SmartRecruiters `PHONEPELIMITED`), Goldman Sachs (`api-higher.gs.com/gateway/api/v1/graphql`), D.E. Shaw India (`deshawindia.com/careers` `__NEXT_DATA__`), Two Sigma (`careers.twosigma.com` Avature), Balyasny (`bamlp.wd5` CXS), Google Careers India SSR, Citadel & Citadel Securities SSR, Rippling API, Millennium Eightfold, Microsoft PCSX, Netflix Eightfold.',
    '',
    '| # | Company | Title | Location | Source | URL |',
    '|---|---------|-------|----------|--------|-----|',
    ...manualFiltered.map((j, i) =>
      `| ${i + 1} | ${j.company} | ${j.title.replace(/\|/g, '/')} | ${j.location.replace(/\|/g, '/')} | ${j.source} | ${j.url} |`,
    ),
    '',
  ];
  fs.writeFileSync(manualMdPath, manualMd.join('\n'), 'utf8');

  return {
    companiesBefore,
    companiesAfter,
    verifiedAdded,
    fastBoardsSwept: TIER1_FAST_BOARDS.length,
    fastPostingsRaw: fastPostings.length,
    fastFitMatched: fastMatched.length,
    fastInserted,
    fastDup,
    fastRejected,
    amazonRaw: amazonRaw.length,
    amazonFit: amazonFiltered.length,
    amazonFresh: freshAmazonShortlist.length,
    amazonInserted,
    amazonDup,
    amazonRejected,
    manualRaw: manualRaw.length,
    manualFit: manualFiltered.length,
    applyDb,
    addBoards,
    topAmazon: amazonExport.slice(0, 10).map((j) => ({ score: j.score, yoe: j.minYears, title: j.title, location: j.location, url: j.url })),
    sampleFastQueued: fastMatched.slice(0, 10).map((j) => `${j.company}: ${j.title} [${j.location}]`),
    sampleManual: manualFiltered.slice(0, 10).map((j) => `${j.company}: ${j.title} [${j.location}]`),
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = new Set(process.argv.slice(2));
  if (args.has('--list-amazon')) {
    const p = path.resolve('out/manual-cu/amazon-india-shortlist.json');
    if (!fs.existsSync(p)) {
      console.error('Run scripts/harvest-amazon-quant.ts first to generate shortlist.');
      process.exit(1);
    }
    const d = JSON.parse(fs.readFileSync(p, 'utf8'));
    for (const [i, j] of (d.jobs || []).slice(0, 20).entries()) {
      console.log(`${i + 1}. [score=${j.score} yoe=${j.minYears ?? '?'}] ${j.title} | ${j.location} | ${j.url}`);
    }
  } else {
    runAmazonQuantHarvest({ addBoards: args.has('--add-boards'), applyDb: args.has('--apply-db') })
      .then((res) => console.log(JSON.stringify(res, null, 2)))
      .catch((err) => { console.error(err); process.exit(1); });
  }
}
