// tests/intake-replay.test.ts
// P2: replay the same catalogue snapshot twice — the second poll must add
// nothing (idempotency) and the per-ATS totals must reconcile. Fully fake
// fetcher (catalogue + employer pages): no real network, no shared state.
// Run: node --import tsx --test tests/intake-replay.test.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CatalogueIntake } from '../src/autoapply/intake.js';
import { AutoaplyQueueManager } from '../src/autoapply/autoaply.js';

const CATALOGUE = [
  { id: 'lever-1', url: 'https://jobs.lever.co/exampleco/req-1', company: 'ExampleCo', title: 'Software Engineer', location: 'India', lastSeen: '2026-12-06T00:00:00Z' },
  { id: 'lever-2', url: 'https://jobs.lever.co/exampleco/req-2', company: 'ExampleCo', title: 'Backend Engineer', location: 'India', lastSeen: '2026-12-06T00:00:00Z' },
  { id: 'gh-1', url: 'https://boards.greenhouse.io/exampleco2/jobs/111222', company: 'GreenCo', title: 'Platform Engineer', location: 'India', lastSeen: '2026-12-06T00:00:00Z' },
];

// preflightJob probes the ATS JSON APIs, so the fake fetcher serves those
// shapes; the HTML branch is the fallback for unknown providers.
const FAKE_API_JSON: Array<[string, string]> = [
  ['api.lever.co', JSON.stringify({ text: 'Software Engineer, 0-2 years experience, India', description: 'Software Engineer, 0-2 years experience, India', hostedUrl: 'https://jobs.lever.co/exampleco/req-1', title: 'Software Engineer', categories: { location: 'India' } })],
  ['boards-api.greenhouse.io', JSON.stringify({ title: 'Platform Engineer', descriptionPlain: 'Platform Engineer, 0-2 years experience, India', location: { name: 'India' }, published: true })],
];

function fakeFetcher(state: { catalogueHits: number }) {
  return (async (input: any) => {
    const url = String(input);
    if (url.includes('/jobs.json')) {
      state.catalogueHits++;
      return new Response(JSON.stringify(CATALOGUE), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const match = FAKE_API_JSON.find(([host]) => url.includes(host));
    if (match) return new Response(match[1], { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response('<html><body>role 0-2 years India</body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
  }) as unknown as typeof fetch;
}

test('P2: replaying the same snapshot twice imports once, adds zero, and reconciles per ATS', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'intake-replay-'));
  const state = { catalogueHits: 0 };
  try {
    const stateDir = path.join(root, 'state');
    const queue = new AutoaplyQueueManager({ statePath: path.join(root, 'queue.sqlite'), candidateId: 'test-candidate', infiniteMode: true });
    const profile = { personal: { email: 'test@example.test' }, professional: { expectedSalary: 1200000 } } as any;
    const intake = new CatalogueIntake({
      source: 'https://catalogue.test/jobs.json',
      stateDir,
      queue,
      profile: () => profile,
      fetcher: fakeFetcher(state),
    });
    const first = await intake.poll();
    assert.equal(first.imported, CATALOGUE.length, 'first poll imports each distinct requisition once');
    assert.equal(first.skipped, 0, 'eligible fixture postings are not skipped on first import');

    const second = await intake.poll();
    assert.equal(second.imported, 0, 'second poll of an identical snapshot imports nothing');
    assert.equal(second.retry + second.skipped, 0, 'known non-terminal rows are left untouched on replay');

    const jobs = queue.list();
    assert.equal(jobs.filter(j => j.status === 'queued').length, CATALOGUE.length, 'exactly one queue row per requisition after two polls');

    // Per-ATS reconciliation: the intake history line carries perAts counts and
    // every catalogue row must be accounted for on its own ATS.
    const historyPath = path.join(stateDir, 'intake-history.jsonl');
    assert.ok(fs.existsSync(historyPath), 'intake history is written');
    const lines = fs.readFileSync(historyPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(lines.length, 2, 'one history line per poll');
    // First poll: per-ATS reconciliation — every catalogue row accounted on its own ATS.
    assert.deepEqual(lines[0].perAts, {
      lever: { decisions: 2, imported: 2, skipped: 0, retry: 0 },
      greenhouse: { decisions: 1, imported: 1, skipped: 0, retry: 0 },
    });
    // Second poll: known non-terminal rows produce no decisions at all.
    assert.deepEqual(lines[1].perAts, {});
    assert.equal(jobs.length, CATALOGUE.length, 'zero inserts on replay with all inputs accounted for');
    assert.equal(state.catalogueHits, 2, 'catalogue fetched once per poll');
  } finally {
    try { queue.close(); } catch { /* best-effort */ }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* sqlite handle release can lag on Windows */ }
  }
});

// P1/P2 (post-run-100): tenant-ID collision, changed requisition and an old
// snapshot. The catalogue carries provider-scoped ids so the identity must
// include the tenant: two tenants sharing requisition id 42 are distinct rows.
const COLLISION_CATALOGUE = [
  { id: 'greenhouse:tenanta:42', url: 'https://boards.greenhouse.io/tenantA/jobs/42', company: 'Tenant A Co', title: 'Platform Engineer', location: 'India', lastSeen: '2026-12-07T00:00:00Z' },
  { id: 'greenhouse:tenantb:42', url: 'https://boards.greenhouse.io/tenantB/jobs/42', company: 'Tenant B Co', title: 'Platform Engineer', location: 'India', lastSeen: '2026-12-07T00:00:00Z' },
];
const UPDATED_CATALOGUE = [
  // Same requisition identity (greenhouse:tenanta:42), changed title.
  { id: 'greenhouse:tenanta:42', url: 'https://boards.greenhouse.io/tenantA/jobs/42', company: 'Tenant A Co', title: 'Platform Engineer II', location: 'India', lastSeen: '2026-12-07T06:00:00Z' },
  // tenantB absent: the old snapshot must not touch the existing row.
];

test('P1/P2: tenant-ID collision stays distinct, a changed requisition updates in place, an old snapshot removes nothing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'intake-collision-'));
  const state = { hits: 0 };
  const catalogues = [COLLISION_CATALOGUE, COLLISION_CATALOGUE, UPDATED_CATALOGUE];
  const fetcher = (async (input: any) => {
    const url = String(input);
    if (url.includes('/jobs.json')) {
      const catalogue = catalogues[Math.min(state.hits, catalogues.length - 1)];
      state.hits++;
      return new Response(JSON.stringify(catalogue), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const match = FAKE_API_JSON.find(([host]) => url.includes(host));
    if (match) return new Response(match[1], { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response('<html><body>role 0-2 years India</body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
  }) as unknown as typeof fetch;
  let queue: InstanceType<typeof AutoaplyQueueManager> | undefined;
  try {
    const stateDir = path.join(root, 'state');
    queue = new AutoaplyQueueManager({ statePath: path.join(root, 'queue.sqlite'), candidateId: 'test-candidate', infiniteMode: true });
    const profile = { personal: { email: 'test@example.test' }, professional: { expectedSalary: 1200000 } } as any;
    const intake = new CatalogueIntake({
      source: 'https://catalogue.test/jobs.json',
      stateDir,
      queue,
      profile: () => profile,
      fetcher,
    });
    const first = await intake.poll();
    assert.equal(first.imported, 2, 'both tenant-scoped requisitions import as distinct rows despite the shared id 42');
    const jobs1 = queue.list();
    const keys1 = jobs1.map(j => j.canonicalKey).sort();
    assert.ok(keys1.includes('greenhouse:tenanta:42'), 'tenant A identity is tenant-scoped');
    assert.ok(keys1.includes('greenhouse:tenantb:42'), 'tenant B identity is tenant-scoped');

    const second = await intake.poll();
    assert.equal(second.imported, 0, 'identical replay adds zero');
    assert.equal(queue.list().length, 2, 'still exactly one row per tenant requisition');

    const third = await intake.poll();
    assert.equal(third.updated, 1, 'the changed requisition is recorded as its own update disposition');
    assert.equal(third.imported, 0, 'an updated requisition is not re-imported');
    const jobs3 = queue.list();
    assert.equal(jobs3.length, 2, 'the old snapshot (missing tenantB) removes nothing');
    const tenantA = jobs3.find(j => j.canonicalKey === 'greenhouse:tenanta:42');
    const tenantB = jobs3.find(j => j.canonicalKey === 'greenhouse:tenantb:42');
    assert.ok(tenantA && tenantB, 'both tenant rows survive');
    assert.equal(tenantA!.title, 'Platform Engineer II', 'the refreshed title is attributable to the snapshot poll');
    assert.equal(tenantB!.title, 'Platform Engineer', 'the absent tenantB row keeps its snapshot title');
    assert.equal(tenantA!.status, 'queued', 'the updated row stays queued');

    const lines = fs.readFileSync(path.join(stateDir, 'intake-history.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(lines.length, 3);
    assert.equal(lines[2].totals.updated, 1, 'the history line attributes the update to this poll');
    assert.deepEqual(lines[2].perAts, { greenhouse: { decisions: 1, imported: 0, skipped: 0, retry: 0 } }, 'the update is accounted on its own ATS');
  } finally {
    try { queue?.close(); } catch { /* best-effort */ }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* sqlite handle release can lag on Windows */ }
  }
});
