import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync('state/autoapply/portal-review/queue.sqlite', { readOnly: true });
const rows = db.prepare(`
  SELECT last_error, count(*) as count 
  FROM applications 
  WHERE status = 'paused_for_review' 
  GROUP BY last_error 
  ORDER BY count DESC
`).all();
console.log(rows);
