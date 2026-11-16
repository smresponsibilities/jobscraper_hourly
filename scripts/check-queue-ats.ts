import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync('state/autoapply/portal-review/queue.sqlite', { readOnly: true });
const query = `
  SELECT 
    CASE 
      WHEN normalized_url LIKE '%greenhouse.io%' THEN 'greenhouse'
      WHEN normalized_url LIKE '%lever.co%' THEN 'lever'
      WHEN normalized_url LIKE '%ashbyhq.com%' THEN 'ashby'
      WHEN normalized_url LIKE '%smartrecruiters.com%' THEN 'smartrecruiters'
      WHEN normalized_url LIKE '%myworkdayjobs.com%' THEN 'workday'
      ELSE 'other'
    END as ats,
    count(*) as count
  FROM applications
  WHERE status = 'queued'
  GROUP BY ats
`;
console.log(db.prepare(query).all());
