// Direct AI-engineering requisition loader: read the cached catalogue snapshot,
// apply static eligibility (supported ATS, India location, minYears<=2, title
// filter, senior-title exclusion), dedupe against the queue, insert directly.
// The network fit-probe stays with the hourly intake; these rows carry
// source:'ai-req-load' and are eligible for the submit loop immediately.
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const snap = JSON.parse(fs.readFileSync('state/autoapply/portal-review/catalogue-snapshot.json', 'utf8'));
const jobs = snap.jobs || [];
const db = new DatabaseSync('state/autoapply/portal-review/queue.sqlite');
const AI_TITLE = /\b(?:ai|gen\s?ai|generative\s+ai|llm|ml|machine\s+learning|deep\s+learning|nlp|applied\s+ai|ai\s*\/\s*ml)\b[\s\S]{0,40}?(?:engineer|engineering|developer|scientist|specialist|architect)|(?:engineer|engineering|developer|scientist)[\s\S]{0,30}?\b(?:ai|ml|machine\s+learning|llm)\b/i;
const SENIOR = /\b(?:senior|sr\.?|staff|principal|lead|manager|director|architect\s+ii+|ii\b|iii\b|iv\b)\b/i;
const INDIA = /india|bangalore|bengaluru|hyderabad|pune|chennai|gurugram|gurgaon|noida|mumbai|delhi|remote/i;
const ATS = (u) => /greenhouse\.io|gh_jid=/i.test(u) ? 'greenhouse' : /lever\.co|workable\.com/i.test(u) ? 'lever' : /ashbyhq\.com/i.test(u) ? 'ashby' : /breezy\.hr/i.test(u) ? 'breezy' : null;
const existing = new Set(db.prepare('SELECT normalized_url FROM applications').all().map(r => r.normalized_url));
const CANDIDATE = db.prepare('SELECT candidate_id FROM applications LIMIT 1').get().candidate_id;
const alsoIds = new Set(db.prepare("SELECT payload FROM applications WHERE payload LIKE '%externalJobId%'").all().map(r => { try { return JSON.parse(r.payload).externalJobId || ''; } catch { return ''; } }));
let inserted = 0; const byAts = {}; const samples = [];
const now = Date.now();
const ins = db.prepare('INSERT INTO applications (candidate_id, id, normalized_url, status, payload) VALUES (?, ?, ?, ?, ?)');
for (const j of jobs) {
  const url = String(j.url || '');
  const ats = ATS(url);
  if (!ats) continue;
  const title = String(j.title || '');
  if (!AI_TITLE.test(title)) continue;
  if (SENIOR.test(title)) continue;
  const loc = String(j.location || '');
  if (!INDIA.test(loc)) continue;
  if (j.minYears != null && j.minYears > 2) continue;
  const norm = url.replace(/\/apply\/?$/, '').replace(/[?#].*$/, '');
  if (existing.has(norm) || existing.has(url)) continue;
  const id = `autoaply_${now}_${Math.random().toString(36).slice(2, 8)}`;
  const payload = JSON.stringify({ jobUrl: url, company: j.company || '', title, location: loc, externalJobId: j.id || '', postedAt: j.postedAt || '', lastSeen: j.lastSeen || '', source: 'ai-req-load', minYears: j.minYears ?? null });
  ins.run(CANDIDATE, id, norm, 'queued', payload);
  existing.add(norm);
  inserted++;
  byAts[ats] = (byAts[ats] || 0) + 1;
  if (samples.length < 10) samples.push({ company: j.company, title: title.slice(0, 60), ats, loc: loc.slice(0, 40) });
}
db.close();
console.log('catalogue rows:', jobs.length, '| AI-eligible inserted:', inserted, '| byAts:', JSON.stringify(byAts));
for (const s of samples) console.log('-', s.ats, '|', s.company, '|', s.title, '|', s.loc);
