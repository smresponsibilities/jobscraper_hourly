// scratch/park-sr.mjs — park SmartRecruiters rows by id suffix (full-id lookup), matching kit-park's schema.
// Usage: node scratch/park-sr.mjs <idSuffix> [reason]
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('D:/Jobscraper-next/state/autoapply/portal-review/queue.sqlite');
const suffix = process.argv[2] || '';
const reason = process.argv[3] || 'SR_FORM_UNAVAILABLE';
const rows = db.prepare("SELECT id FROM applications WHERE status='queued'").all();
const hit = rows.find((r) => r.id.endsWith(suffix));
if (!hit) { console.log('NOT_FOUND:' + suffix); db.close(); process.exit(1); }
db.prepare("UPDATE applications SET status='paused_for_review', last_error=? WHERE id=?").run(reason, hit.id);
console.log('PARKED ' + hit.id + ' ' + reason);
db.close();
