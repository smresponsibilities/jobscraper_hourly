import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync('state/autoapply/portal-review/queue.sqlite', { readOnly: true });
const r = db.prepare('SELECT id, status, normalized_url, payload FROM applications WHERE payload LIKE ?').all('%744000161220364%');
console.log('Results:', r.length);
for (const row of r as any[]) {
  const p = JSON.parse(row.payload || '{}');
  console.log({ id: row.id, status: row.status, company: p.company, title: p.title, url: p.jobUrl });
}
