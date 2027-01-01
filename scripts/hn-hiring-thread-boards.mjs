import fs from 'node:fs';
import { extractAtsLinksFromHtml } from '../src/discovery/ats-board-resolver.js';

// Harvest REAL ats boards from an "Ask HN: Who is hiring?" thread.
// Usage: node scripts/hn-hiring-thread-boards.mjs [threadObjectId]
// Default: latest monthly hiring thread found via Algolia title search.

async function findLatestHiringThread() {
  const url =
    'https://hn.algolia.com/api/v1/search_by_date?tags=story,ask_hn' +
    '&query=Ask%20HN%3A%20Who%20is%20hiring&hitsPerPage=5&restrictSearchableAttributes=title';
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  const json = await res.json();
  const hit = (json.hits || []).find((h) => /who is hiring/i.test(h.title || ''));
  if (!hit) throw new Error('no hiring thread found');
  return { id: hit.objectID, title: hit.title, numComments: hit.num_comments };
}

async function fetchThreadComments(objectId) {
  const res = await fetch(`https://hn.algolia.com/api/v1/items/${objectId}`, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
  });
  if (!res.ok) throw new Error(`thread fetch ${res.status}`);
  const json = await res.json();
  const out = [];
  const walk = (nodes, depth) => {
    for (const n of nodes || []) {
      if (n.text) out.push(n.text);
      if (depth < 2 && Array.isArray(n.children)) walk(n.children, depth + 1);
    }
  };
  walk(json.children, 0);
  return { comments: out.length, texts: out };
}

function checkBoardHasLiveJobs(ats, slug, timeoutMs = 4000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let url = '';
  if (ats === 'greenhouse') url = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs`;
  else if (ats === 'ashby') url = `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}`;
  else if (ats === 'lever') url = `https://api.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json&limit=5`;
  else if (ats === 'smartrecruiters') url = `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(slug)}/postings?limit=5`;
  else return Promise.resolve(0);
  return fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }, signal: ctrl.signal })
    .then((res) => (res.ok ? res.json().catch(() => null) : null))
    .then((data) => {
      if (!data) return 0;
      if (Array.isArray(data)) return data.length;
      if (Array.isArray(data.jobs)) return data.jobs.length;
      if (Array.isArray(data.content)) return data.content.length;
      return 0;
    })
    .catch(() => 0)
    .finally(() => clearTimeout(timer));
}

const ISOLATED = new Set(['stripe', 'avoca', 'ssctech', 'paypal']);

async function main() {
  const thread = process.argv[2] ? { id: process.argv[2], title: 'arg', numComments: 0 } : await findLatestHiringThread();
  console.log(`thread: ${thread.id} ${thread.title} (${thread.numComments} comments)`);

  const { comments, texts } = await fetchThreadComments(thread.id);
  console.log(`comments scanned (depth<=2): ${comments}`);
  console.log(
    `mention check: greenhouse=${(texts.join(' ').match(/greenhouse/g) || []).length} ashby=${(texts.join(' ').match(/ashby/g) || []).length} lever=${(texts.join(' ').match(/lever/g) || []).length}`
  );

  const found = [];
  const seenFound = new Set();
  for (const html of texts) {
    for (const l of extractAtsLinksFromHtml(html)) {
      const key = `${l.ats}:${l.boardSlug}`;
      if (!seenFound.has(key)) {
        seenFound.add(key);
        found.push({ ats: l.ats, slug: l.boardSlug });
      }
    }
  }
  console.log(`ats links found in thread: ${found.length}`);

  const raw = JSON.parse(fs.readFileSync('companies.json', 'utf8'));
  const isWrapper = !Array.isArray(raw) && Array.isArray(raw?.companies);
  const list = isWrapper ? raw.companies : raw;
  const existing = new Set(
    list.map((item) => {
      const ats = String(item.ats || item.provider || item.type || '').toLowerCase();
      const slug = String(item.token || item.slug || item.board || item.id || '').toLowerCase();
      return `${ats}:${slug}`;
    })
  );

  const candidates = found.filter((c) => !ISOLATED.has(c.slug) && !existing.has(`${c.ats}:${c.slug}`));
  console.log(`new candidates (not already in companies.json): ${candidates.length}`);

  let verifiedAdded = 0;
  const batchSize = 40;
  for (let i = 0; i < candidates.length; i += batchSize) {
    const batch = candidates.slice(i, i + batchSize);
    const results = await Promise.all(batch.map(async (c) => ({ c, jobs: await checkBoardHasLiveJobs(c.ats, c.slug) })));
    for (const { c, jobs } of results) {
      if (jobs <= 0) continue;
      list.push({ name: c.slug, ats: c.ats, industry: 'tech', source: 'discovered', token: c.slug });
      verifiedAdded++;
      console.log(`  + ${c.ats}:${c.slug} (${jobs} jobs)`);
    }
  }

  if (verifiedAdded > 0) {
    fs.writeFileSync('companies.json', JSON.stringify(isWrapper ? { ...raw, companies: list } : list, null, 2));
  }
  console.log(
    JSON.stringify({
      threadId: thread.id,
      comments,
      atsLinksFound: found.length,
      newCandidates: candidates.length,
      verifiedLiveAdded: verifiedAdded,
      afterCount: list.length,
    })
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
