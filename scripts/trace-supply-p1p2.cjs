// scripts/trace-supply-p1p2.cjs
// P1/P2 supply trace (read-only, 7 December 2026): follow 10 distinct queued
// postings across the origin registry (companies.json), the refreshed snapshot
// (data/jobs.json) and SQLite. For each row record source ref, freshness,
// board identity and whether the snapshot/registry still knows the tenant and
// requisition. Names the first unmatched tenant or requisition. No writes.
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');

const DB = 'state/autoapply/portal-review/queue.sqlite';
const out = [];
const db = new DatabaseSync(DB, { readOnly: true });
const rows = db.prepare(`
  SELECT id, normalized_url, status, payload FROM applications
  WHERE status IN ('queued','paused_for_review')
    AND (normalized_url LIKE '%lever.co%' OR normalized_url LIKE '%greenhouse.io%' OR normalized_url LIKE '%ashbyhq.com%')
  ORDER BY rowid DESC LIMIT 400`).all();
db.close();

let snapshot = { jobs: [] };
try { snapshot = JSON.parse(fs.readFileSync('data/jobs.json', 'utf8')); } catch (e) { out.push({ warn: 'data/jobs.json unreadable: ' + e.message }); }
const snapJobs = Array.isArray(snapshot) ? snapshot : snapshot.jobs || [];
const snapIndex = new Map();
for (const j of snapJobs) {
  const url = String(j.jobUrl || j.url || j.absolute_url || '');
  if (url) snapIndex.set(url, j);
}
let registry = {};
try { registry = JSON.parse(fs.readFileSync('companies.json', 'utf8')); } catch (e) { out.push({ warn: 'companies.json unreadable: ' + e.message }); }
const companies = Array.isArray(registry) ? registry : registry.companies || Object.values(registry).filter(v => v && typeof v === 'object');
const boardTokens = new Set();
for (const c of companies) {
  for (const key of ['boardToken', 'board', 'token', 'boardKey', 'slug']) {
    if (c && typeof c === 'object' && c[key]) boardTokens.add(String(c[key]).toLowerCase());
  }
}

function hostTenant(u) {
  try { return new URL(u).hostname.toLowerCase(); } catch { return ''; }
}

const seen = new Set();
const traced = [];
let firstUnmatched = null;
for (const r of rows) {
  if (seen.size >= 10) break;
  if (seen.has(r.id)) continue;
  seen.add(r.id);
  let p = {};
  try { p = JSON.parse(r.payload); } catch {}
  const url = String(p.jobUrl || r.normalized_url || '');
  const host = hostTenant(url);
  const req = String(p.externalJobId || p.requisition || (url.match(/(\d{4,}|[0-9a-f-]{36})/) || [])[1] || '');
  const inSnapshot = snapIndex.has(url);
  const snapshotMatch = !inSnapshot && req
    ? [...snapIndex.entries()].find(([, j]) => String(j.requisition_id || j.externalJobId || j.id) === req)
    : inSnapshot ? 'by-url' : null;
  const tenantKnown = [...boardTokens].some(t => host.includes(t) || t.includes(host.split('.')[0]));
  const record = {
    jobId: r.id, status: r.status, company: String(p.company || ''), host,
    requisition: req, sourceRef: String(p.source || p.origin || 'queue'),
    freshness: p.lastSeen || p.fitCheckedAt || null,
    inSnapshot, snapshotMatch: snapshotMatch || null, tenantKnown,
  };
  if (!firstUnmatched && (!inSnapshot || !snapshotMatch)) firstUnmatched = { ...record, unmatched: !inSnapshot ? 'posting absent from refreshed snapshot' : 'requisition id not found in snapshot' };
  traced.push(record);
}
const result = { at: new Date().toISOString(), traced: traced.length, firstUnmatched, rows: traced, registryBoardTokens: boardTokens.size, snapshotJobs: snapJobs.length };
fs.writeFileSync('out/workhorse-p1p2-supply-trace.json', JSON.stringify(result, null, 2));
console.log(`traced=${traced.length} firstUnmatched=${firstUnmatched ? JSON.stringify(firstUnmatched.unmatched) + ' ' + firstUnmatched.company : 'none'}`);
for (const t of traced) console.log(`${t.company.slice(0, 24).padEnd(24)} ${t.status.slice(0, 17).padEnd(17)} snap=${t.inSnapshot ? 'y' : 'n'} tenant=${t.tenantKnown ? 'y' : 'n'} req=${String(t.requisition).slice(0, 12)}`);
