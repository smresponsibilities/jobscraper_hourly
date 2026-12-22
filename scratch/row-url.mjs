// scratch/row-url.mjs — resolve a queued row's job URL by id suffix. Usage: node scratch/row-url.mjs <idSuffix>
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync('D:/Jobscraper-next/state/autoapply/portal-review/queue.sqlite');
const suffix = process.argv[2] || '';
const rows = db.prepare("SELECT id, payload FROM applications WHERE status='queued'").all();
const hit = rows.find((r) => r.id.endsWith(suffix));
if (!hit) { console.log('NOT_FOUND:' + suffix); db.close(); process.exit(1); }
let p = {};
try { p = JSON.parse(hit.payload); } catch {}
console.log(hit.id + ' ' + (p.jobUrl || p.url || 'NO_URL'));
db.close();
