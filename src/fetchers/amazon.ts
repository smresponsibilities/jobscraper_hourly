import type { Company, RawJob } from '../types.js';
import { getJson } from './util.js';

interface AmazonJob {
  id_icims: string;
  title: string;
  location?: string;
  city?: string;
  country_code?: string;
  job_path: string;
  posted_date?: string;
  basic_qualifications?: string;
  is_manager?: number;
}

const PAGE_SIZE = 100;
const MAX_PAGES = 5;

const AMAZON_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'application/json',
  'Accept-Encoding': 'identity',
};

/**
 * Amazon runs its own search API rather than a hosted ATS. We query India
 * directly instead of pulling the global feed — the unfiltered corpus caps out
 * at 10,000 hits and would be almost entirely US roles. Passing explicit
 * Accept-Encoding: identity prevents Node/undici from truncating chunked gzip
 * responses at ~1022 bytes when the secondary fetch fallback is used.
 */
const QUERIES = [
  'https://www.amazon.jobs/en/search.json?loc_query=India&country=IND',
  'https://www.amazon.jobs/en/search.json?base_query=Software+Development+Engineer&country=IND',
  'https://www.amazon.jobs/en/search.json?base_query=Data+Engineer&country=IND',
  'https://www.amazon.jobs/en/search.json?base_query=Machine+Learning&country=IND',
  'https://www.amazon.jobs/en/search.json?base_query=Applied+Scientist&country=IND',
  'https://www.amazon.jobs/en/search.json?loc_query=Remote&base_query=remote',
];

export async function list(_company: Company): Promise<RawJob[]> {
  const jobs: RawJob[] = [];
  const seen = new Set<string>();

  for (const query of QUERIES) {
    for (let page = 0; page < MAX_PAGES; page++) {
      const data = await getJson<{ hits?: number; jobs?: AmazonJob[] }>(
        `${query}&result_limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}&sort=recent`,
        { headers: AMAZON_HEADERS, adapter: 'amazon' },
      );
      const batch = data.jobs ?? [];
      if (batch.length === 0) break;

      for (const j of batch) {
        const id = String(j.id_icims ?? '').trim();
        if (!id || seen.has(id) || j.is_manager === 1) continue;
        seen.add(id);
        jobs.push({
          externalId: id,
          title: j.title,
          location: j.location ?? [j.city, j.country_code].filter(Boolean).join(', '),
          url: `https://www.amazon.jobs${j.job_path}`,
          postedAt: j.posted_date,
          text: j.basic_qualifications,
        });
      }

      if ((page + 1) * PAGE_SIZE >= (data.hits ?? 0)) break;
    }
  }

  return jobs;
}
