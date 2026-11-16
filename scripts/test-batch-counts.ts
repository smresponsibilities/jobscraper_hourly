import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync('state/autoapply/portal-review/queue.sqlite', { readOnly: true });

const ghRows = db.prepare(`SELECT id, payload FROM applications WHERE status = 'queued' AND normalized_url LIKE '%greenhouse.io%' AND (payload LIKE '%engineer%' OR payload LIKE '%developer%') LIMIT 25`).all() as any[];
const levRows = db.prepare(`SELECT id, payload FROM applications WHERE status = 'queued' AND normalized_url LIKE '%lever.co%' AND (payload LIKE '%engineer%' OR payload LIKE '%developer%') LIMIT 25`).all() as any[];
const ashRows = db.prepare(`SELECT id, payload FROM applications WHERE status = 'queued' AND normalized_url LIKE '%ashbyhq.com%' AND (payload LIKE '%engineer%' OR payload LIKE '%developer%') LIMIT 10`).all() as any[];
const srRows = db.prepare(`SELECT id, payload FROM applications WHERE status = 'queued' AND normalized_url LIKE '%smartrecruiters.com%' AND (payload LIKE '%engineer%' OR payload LIKE '%developer%') LIMIT 20`).all() as any[];
const wdRows = db.prepare(`SELECT id, payload FROM applications WHERE status = 'queued' AND normalized_url LIKE '%myworkdayjobs.com%' AND (payload LIKE '%engineer%' OR payload LIKE '%developer%') LIMIT 20`).all() as any[];

console.log('Counts:', {
  gh: ghRows.length,
  lever: levRows.length,
  ashby: ashRows.length,
  sr: srRows.length,
  wd: wdRows.length
});
