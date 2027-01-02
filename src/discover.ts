import { mkdir, writeFile } from 'node:fs/promises';
import type { Ats, Company } from './types.js';
import { FETCHERS } from './fetchers/index.js';
import { getJson, mapLimit, UA } from './fetchers/util.js';
import { isServiceCompany, locationMatches, roleFamily } from './filter.js';
import { evaluateCandidateJobFit } from './autoapply/candidate-fit-filter.js';
import { loadCompanies, readJson, saveCompanies } from './state.js';
import { boardKey } from './board-url.js';
import { CONCURRENCY } from './config.js';

/** Safety cap on rows parsed from one block, to bound memory. */
const MAX_ROWS_PER_BLOCK = 250_000;
/** Ceiling on boards added per weekly run, so the corpus grows steadily. */
const MAX_NEW_PER_RUN = 250;
/** Where the CDX page cursor lives, so successive runs scan new ground. */
const CURSOR_PATH = 'state/discover-cursor.json';

interface CdxRow {
  url: string;
}

const PATTERNS: { pattern: string; ats: Ats }[] = [
  { pattern: 'boards.greenhouse.io/*', ats: 'greenhouse' },
  { pattern: 'job-boards.greenhouse.io/*', ats: 'greenhouse' },
  { pattern: 'jobs.lever.co/*', ats: 'lever' },
  { pattern: 'jobs.ashbyhq.com/*', ats: 'ashby' },
  { pattern: 'jobs.smartrecruiters.com/*', ats: 'smartrecruiters' },
  { pattern: '*.breezy.hr/*', ats: 'breezy' },
  { pattern: '*.recruitee.com/*', ats: 'recruitee' },
  { pattern: '*.teamtailor.com/*', ats: 'teamtailor' },
  { pattern: '*.myworkdayjobs.com', ats: 'workday' },
];

/** Board tokens that are ATS plumbing rather than companies. */
const NOT_A_COMPANY = /^(embed|api|v1|assets|static|images|css|js|robots|sitemap|favicon|_next|www|app|cdn|mail|docs|blog|help|support|status|career|careers|jobs|oneclick-ui|ni|oauth|candidate)$/i;

async function latestIndex(): Promise<string> {
  const collections = await getJson<{ 'cdx-api': string }[]>(
    'https://index.commoncrawl.org/collinfo.json',
  );
  const newest = collections[0]?.['cdx-api'];
  if (!newest) throw new Error('no Common Crawl collection found');
  return newest;
}

/**
 * The CDX API streams JSON Lines, not a JSON array, and returns rows in
 * alphabetical URL order.
 *
 * Paging is by *block*, and `limit` truncates before paging applies — passing
 * both silently returns an empty page 1, so every run would rescan the same
 * `0x…2k` slice forever and find nothing new after the first. `pageSize=1`
 * takes exactly one block per run and the cursor walks them.
 */
async function cdxRows(indexUrl: string, pattern: string, page: number): Promise<CdxRow[]> {
  const res = await fetch(
    `${indexUrl}?url=${encodeURIComponent(pattern)}&output=json&page=${page}&pageSize=1`,
    { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(300_000) },
  );
  if (!res.ok) return [];
  const body = await res.text();
  return body
    .split('\n')
    .filter(Boolean)
    .slice(0, MAX_ROWS_PER_BLOCK)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as CdxRow];
      } catch {
        return [];
      }
    });
}

function parseCandidate(url: string, ats: Ats): Company | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const segments = parsed.pathname.split('/').filter(Boolean);

  if (ats === 'workday') {
    // Sandbox tenants (impl-wd502 and friends) serve fake jobs. Skip them.
    const [tenant, host] = parsed.hostname.split('.');
    if (!tenant || !host || host.startsWith('impl')) return null;
    const isLocale = /^[a-z]{2}-[A-Za-z]{2}$/.test(segments[0] ?? '');
    const site = isLocale ? segments[1] : segments[0];
    if (!site) return null;
    return { name: tenant, ats, token: tenant, host, site, industry: 'tech', source: 'discovered' };
  }

  if (ats === 'breezy' || ats === 'recruitee' || ats === 'teamtailor') {
    const sub = parsed.hostname.split('.')[0]?.toLowerCase();
    if (!sub || NOT_A_COMPANY.test(sub)) return null;
    return { name: sub, ats, token: sub, industry: 'tech', source: 'discovered' };
  }

  const token = segments[0];
  if (!token || NOT_A_COMPANY.test(token)) return null;
  return { name: token, ats, token, industry: 'tech', source: 'discovered' };
}

/**
 * A board only earns a slot if it currently has at least one eligible India/remote
 * engineering role. Without this gate the harvest adds non-India or non-tech boards
 * that dilute the queue.
 */
async function isWorthKeeping(company: Company): Promise<boolean> {
  try {
    const jobs = await FETCHERS[company.ats].list(company);
    return (
      jobs.length > 0 &&
      jobs.some(
        (job) =>
          locationMatches(job.location) &&
          roleFamily(job.title, company.industry) !== null &&
          evaluateCandidateJobFit({
            company: company.name,
            title: job.title,
            location: job.location,
            url: job.url,
          }).allowed,
      )
    );
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const existing = await loadCompanies();
  const known = new Set(existing.map(boardKey));

  const deadRaw = await readJson<Record<string, number>>('state/dead-board-slugs.json', {});
  const deadNow = Date.now();
  const deadTtlMs = 14 * 24 * 3600_000;

  const indexUrl = await latestIndex();
  console.log(`harvesting from ${indexUrl}`);

  const cursor = await readJson<{ page: number }>(CURSOR_PATH, { page: 0 });
  console.log(`scanning CDX page ${cursor.page}`);

  const candidates = new Map<string, Company>();
  let exhausted = 0;

  for (const { pattern, ats } of PATTERNS) {
    const rows = await cdxRows(indexUrl, pattern, cursor.page);
    if (rows.length === 0) exhausted++;
    for (const row of rows) {
      const candidate = parseCandidate(row.url, ats);
      if (!candidate) continue;
      if (isServiceCompany(candidate.name)) continue;
      const key = boardKey(candidate);
      const deadKey = `${candidate.ats}:${candidate.token.toLowerCase()}`;
      const deadTs = deadRaw[deadKey] || 0;
      if (deadTs && deadNow - deadTs < deadTtlMs) continue;
      if (known.has(key) || candidates.has(key)) continue;
      candidates.set(key, candidate);
    }
    console.log(`  ${pattern}: ${rows.length} rows, ${candidates.size} unique candidates so far`);
  }

  const list = [...candidates.values()];
  console.log(`probing ${list.length} candidates for India/remote roles`);

  const keep: Company[] = [];
  await mapLimit(list, CONCURRENCY, async (candidate) => {
    if (keep.length >= MAX_NEW_PER_RUN) return;
    if (await isWorthKeeping(candidate)) {
      keep.push(candidate);
      console.log(`  + ${candidate.ats}:${candidate.token}`);
    }
  });

  // Advance the cursor whichever way the run went — wrapping to 0 once every
  // pattern comes back empty, so the sweep cycles rather than dead-ends.
  const nextPage = exhausted === PATTERNS.length ? 0 : cursor.page + 1;
  if (process.env.DRY_RUN === '1') {
    console.log(`[dry-run] would save cursor page=${nextPage} and append ${keep.length} boards; skipping disk writes`);
    return;
  }
  await mkdir('state', { recursive: true });
  await writeFile(CURSOR_PATH, `${JSON.stringify({ page: nextPage })}\n`, 'utf8');
  console.log(`next run scans CDX page ${nextPage}`);

  if (keep.length === 0) {
    console.log('no new boards worth adding');
    return;
  }

  await saveCompanies([...existing, ...keep]);
  console.log(`added ${keep.length} boards (${existing.length} -> ${existing.length + keep.length})`);
  console.log('review companies.json — discovered entries default to industry "tech"');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
