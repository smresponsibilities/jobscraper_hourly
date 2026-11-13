// scripts/reconcile-ambiguous-submissions.ts
/**
 * Read-only reconciliation of applications whose outcome is ambiguous: the
 * runner clicked Submit but never observed a confirmation. These are the rows
 * that make the applied/failed split lie in both directions - a real submission
 * counted as a failure, or a failed one silently counted as applied.
 *
 * This script never mutates queue.sqlite. It classifies each ambiguous row and
 * writes evidence so a human (or a later, authorised step) can decide.
 *
 *   npx tsx scripts/reconcile-ambiguous-submissions.ts
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

interface Row {
  id: string;
  candidateId: string;
  canonicalKey: string | null;
  normalizedUrl: string | null;
  status: string;
  lastError: string | null;
  payload: string | null;
}

type Verdict = 'confirmed_by_evidence' | 'ambiguous' | 'no_evidence';

const AMBIGUOUS = /no receipt|receipt|unconfirmed|submit clicked|verify the employer|may have reached|interrupted|timed out/i;
const CONFIRMED = /confirmation observed|existing application|submitted|applied/i;

const stateDir = path.resolve('state/autoapply/portal-review');
const dbPath = path.join(stateDir, 'queue.sqlite');
const outPath = path.resolve('state/autoapply/reconciliation-report.json');

function sessionDirFor(canonicalKey: string | null, url: string | null): string | undefined {
  const key = canonicalKey || url;
  if (!key) return undefined;
  return path.join(stateDir, 'applications', createHash('sha256').update(key).digest('hex').slice(0, 20));
}

function evidenceFor(dir: string | undefined): string[] {
  if (!dir || !fs.existsSync(dir)) return [];
  try {
    return fs
      .readdirSync(dir)
      .filter(name => /receipt|confirm|thank|partial-report/i.test(name))
      .slice(0, 6);
  } catch {
    return [];
  }
}

const db = new DatabaseSync(dbPath, { readOnly: true });
let rows: Row[] = [];
try {
  db.exec('PRAGMA busy_timeout = 4000');
  rows = db
    .prepare(
      `SELECT id, candidate_id AS candidateId, canonical_key AS canonicalKey, normalized_url AS normalizedUrl,
              status, last_error AS lastError, payload
         FROM applications
        WHERE status IN ('submitted','paused_for_review')
        ORDER BY rowid DESC
        LIMIT 2000`
    )
    .all() as unknown as Row[];
} finally {
  db.close();
}

const report = {
  generatedAt: new Date().toISOString(),
  scanned: rows.length,
  counts: { confirmed_by_evidence: 0, ambiguous: 0, no_evidence: 0 } as Record<Verdict, number>,
  items: [] as Array<{ id: string; status: string; verdict: Verdict; reason: string; url: string | null; evidence: string[] }>,
};

for (const row of rows) {
  const reason = `${row.lastError || ''} ${row.payload || ''}`;
  const dir = sessionDirFor(row.canonicalKey, row.normalizedUrl);
  const evidence = evidenceFor(dir);
  let verdict: Verdict;
  if (reason.match(CONFIRMED) && !reason.match(/no receipt|unconfirmed/i)) verdict = 'confirmed_by_evidence';
  else if (reason.match(AMBIGUOUS) || evidence.length > 0) verdict = 'ambiguous';
  else verdict = 'no_evidence';
  report.counts[verdict]++;
  report.items.push({
    id: row.id,
    status: row.status,
    verdict,
    reason: (row.lastError || '').slice(0, 160),
    url: row.normalizedUrl,
    evidence,
  });
}

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');

const ambiguous = report.items.filter(item => item.verdict === 'ambiguous');
console.log(`Scanned ${report.scanned} rows: ${report.counts.confirmed_by_evidence} confirmed, ${report.counts.ambiguous} ambiguous, ${report.counts.no_evidence} without evidence`);
for (const item of ambiguous.slice(0, 15)) {
  console.log(`  ? ${item.reason.slice(0, 70)} | ${(item.url || '').slice(0, 70)} | evidence: ${item.evidence.join(',') || 'none'}`);
}
console.log(`Report written to ${outPath} (queue.sqlite untouched)`);
