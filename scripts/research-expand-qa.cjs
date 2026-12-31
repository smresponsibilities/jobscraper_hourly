// scripts/research-expand-qa.cjs — executor: match every live-ledger question
// against the rule tables and write grounded answers into candidate.json
// qaBank. Unmatched questions are reported, not fabricated.
const fs = require('node:fs');
const { F } = require('./qa-facts.cjs');
const RULES = [
  ...require('./qa-rules-a.cjs'),
  ...require('./qa-rules-b1.cjs'),
  ...require('./qa-rules-b2.cjs'),
  ...require('./qa-rules-b3.cjs'),
  ...require('./qa-rules-c.cjs'),
  ...require('./qa-rules-d.cjs'),
  ...require('./qa-rules-e.cjs'),
  ...require('./qa-rules-f.cjs'),
  ...require('./qa-rules-g.cjs'),
  ...require('./qa-rules-h.cjs'),
  ...require('./qa-rules-i.cjs'),
];

const led = JSON.parse(fs.readFileSync('state/autoapply/portal-review/unknown-fields-ledger.json', 'utf8'));
const normalize = (s) => String(s).toLowerCase().replace(/::.*$/, '').replace(/[^a-z0-9]+/g, ' ').trim();
const keys = Object.keys(led).map(k => ({ raw: k, norm: normalize(k) }));
const candPath = 'state/autoapply/portal-review/candidate.json';
const cand = JSON.parse(fs.readFileSync(candPath, 'utf8'));
const qa = cand.qaBank || {};
const existingNorms = new Set(Object.keys(qa).map(normalize));

let answered = 0, pending = 0, skipped = 0;
const pendingList = [];
const newEntries = {};
for (const { raw, norm } of keys) {
  if (!norm || existingNorms.has(norm)) { skipped++; continue; }
  const hit = RULES.find(r => r[0].test(raw));
  if (!hit) { pending++; pendingList.push(raw.replace(/::.*$/, '').slice(0, 120)); continue; }
  const answer = typeof hit[1] === 'function' ? hit[1](raw) : hit[1];
  if (answer.startsWith('[PENDING OWNER]') || answer.startsWith('[DO NOT AUTO-ANSWER]')) { pending++; pendingList.push(raw.replace(/::.*$/, '').slice(0, 120)); continue; }
  newEntries[raw.replace(/::.*$/, '').trim()] = answer;
  answered++;
}
// Pass 2: canonical bank questions — matched against the same rule tables.
const CLASSIC = [...require('./qa-classic-1.cjs'), ...require('./qa-classic-2.cjs')];
let classicAnswered = 0, classicPending = [];
for (const q of CLASSIC) {
  const norm = normalize(q);
  if (existingNorms.has(norm) || newEntries[q]) { classicPending.push(q); continue; }
  const hit = RULES.find(r => r[0].test(q));
  if (!hit) { classicPending.push(q); continue; }
  const answer = typeof hit[1] === 'function' ? hit[1](q) : hit[1];
  if (answer.startsWith('[PENDING OWNER]') || answer.startsWith('[DO NOT AUTO-ANSWER]')) { classicPending.push(q); continue; }
  newEntries[q] = answer;
  answered++;
}

Object.assign(qa, newEntries);
cand.qaBank = qa;
fs.writeFileSync(candPath + '.pre-qa-research.bak.json', fs.readFileSync(candPath));
fs.writeFileSync(candPath, JSON.stringify(cand, null, 1));
const report = { classicAnswered, classicPendingCount: classicPending.length, at: new Date().toISOString(), ledgerQuestions: keys.length, answered, pending, skippedExisting: skipped, pendingList: pendingList.slice(0, 60), rulesLoaded: RULES.length, qaBankTotal: Object.keys(qa).length };
fs.writeFileSync('out/qa-research-report.json', JSON.stringify(report, null, 2));
console.log(JSON.stringify({ answered, pending, skippedExisting: skipped, qaBankTotal: report.qaBankTotal }, null, 1));
