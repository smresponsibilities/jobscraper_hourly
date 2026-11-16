import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync('state/autoapply/portal-review/queue.sqlite', { readOnly: true });
const counts = db.prepare('SELECT status, count(*) as count FROM applications GROUP BY status').all();
console.log('Status counts:', counts);

const providerCounts = db.prepare(`
  SELECT 
    CASE 
      WHEN normalized_url LIKE '%greenhouse.io%' THEN 'greenhouse'
      WHEN normalized_url LIKE '%lever.co%' THEN 'lever'
      WHEN normalized_url LIKE '%ashbyhq.com%' THEN 'ashby'
      WHEN normalized_url LIKE '%smartrecruiters.com%' THEN 'smartrecruiters'
      WHEN normalized_url LIKE '%myworkdayjobs.com%' THEN 'workday'
      ELSE 'other'
    END as provider,
    count(*) as count
  FROM applications
  WHERE status = 'queued'
  GROUP BY provider
`).all();
console.log('Queued provider counts:', providerCounts);
