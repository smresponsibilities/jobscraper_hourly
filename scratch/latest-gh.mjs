// scratch/latest-gh.mjs — newest queued greenhouse rows filtered to India/remote. Usage: node scratch/latest-gh.mjs [limit]
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('D:/Jobscraper-next/state/autoapply/portal-review/queue.sqlite');
const limit = Number(process.argv[2] || 40);
const rows = db.prepare("SELECT id, payload FROM applications WHERE status='queued' AND json_extract(payload,'$.ats')='greenhouse' ORDER BY id DESC LIMIT ?").all(limit);
const re = /india|bengaluru|bangalore|hyderabad|remote|pune|chennai|mumbai|noida|gurgaon/i;
const skip = /language|contributor|evaluator|danish|catalan|bosnian|icelandic|kyrgyz|arabic|maltese|french|lao|bengali|norwegian/i;
let n = 0;
for (const r of rows) {
  let p = {};
  try { p = JSON.parse(r.payload); } catch {}
  const loc = p.location || '';
  if (re.test(loc) && !skip.test(p.title || '')) {
    console.log(`${r.id} | ${(p.company || '').slice(0, 22)} | ${(p.title || '').slice(0, 45)} | ${loc.slice(0, 30)} | ${(p.jobUrl || p.url || '').slice(0, 70)}`);
    n++;
    if (n >= 14) break;
  }
}
console.log('SHOWN=' + n);
db.close();
