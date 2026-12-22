// scratch/latest-other.mjs — newest queued non-greenhouse rows by ATS class (any age). Usage: node scratch/latest-other.mjs [perClass]
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('D:/Jobscraper-next/state/autoapply/portal-review/queue.sqlite');
const perClass = Number(process.argv[2] || 4);
const rows = db.prepare("SELECT id, payload FROM applications WHERE status='queued' ORDER BY id ASC").all();
const byClass = new Map();
for (const r of rows) {
  let p = {};
  try { p = JSON.parse(r.payload); } catch {}
  const ats = (p.ats || '?').toLowerCase();
  if (ats === 'greenhouse' || ats === 'workday') continue;
  if (!byClass.has(ats)) byClass.set(ats, []);
  const arr = byClass.get(ats);
  if (arr.length < perClass) arr.push(`${ats} | ${r.id.slice(-6)} | ${(p.company || '').slice(0, 18)} | ${(p.title || '').slice(0, 36)} | ${(p.location || '').slice(0, 18)} | ${(p.jobUrl || p.url || '').slice(0, 60)}`);
}
for (const [ats, arr] of byClass) console.log(arr.join('\n'));
console.log('CLASSES=' + byClass.size);
db.close();
