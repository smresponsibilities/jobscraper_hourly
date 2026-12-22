// Kit: park a queued row by id suffix. Usage: node scratch/kit-park.mjs <idSuffix> [reason]
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync('D:/Jobscraper-next/state/autoapply/portal-review/queue.sqlite');
const suffix = process.argv[2] || '';
const reason = process.argv[3] || 'MANUAL_PARK';
const rows = db.prepare("SELECT id FROM applications WHERE status='queued'").all();
const hits = rows.filter((r) => r.id.endsWith(suffix));
if (!hits.length) { console.log('NOT_FOUND:' + suffix); db.close(); process.exit(1); }
for (const h of hits) {
  db.prepare("UPDATE applications SET status='paused_for_review', last_error=? WHERE id=?").run(reason, h.id);
  console.log('parked rows: 1 (' + h.id + ')');
}
db.close();
