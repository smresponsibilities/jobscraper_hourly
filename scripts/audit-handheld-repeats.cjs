// scripts/audit-handheld-repeats.cjs — P7 read-only audit (2026-12-07):
// classify repeated dispositions in out/pass-1-handheld.jsonl as pre-T3
// (legacy overwrite era) or post-T3 (isDispositioned guard active).
const fs = require('node:fs');
const lines = fs.readFileSync('out/pass-1-handheld.jsonl', 'utf8')
  .trim().split(/\r?\n/).filter(Boolean)
  .map(l => { try { const j = JSON.parse(l); return (j && !Array.isArray(j) && j.verdict) ? j : null; } catch { return null; } })
  .filter(Boolean);
const byKey = {};
for (const r of lines) { const k = r.requisitionKey || r.url || '?'; (byKey[k] = byKey[k] || []).push(r); }
const repeats = Object.entries(byKey).filter(([, v]) => v.length > 1);
const T3 = Date.parse('2026-12-06T16:00:00Z');
let postT3 = 0, preT3 = 0, unknown = 0;
const changedVerdict = [];
for (const [k, list] of repeats) {
  const verdicts = new Set(list.map(r => r.verdict));
  if (verdicts.size > 1) changedVerdict.push({ key: k, verdicts: [...verdicts] });
  for (const r of list) {
    const at = Date.parse(r.at || '');
    if (!Number.isFinite(at)) unknown++;
    else if (at >= T3) postT3++;
    else preT3++;
  }
}
console.log(`repeatPairs=${repeats.length} postT3Rows=${postT3} preT3Rows=${preT3} unknown=${unknown}`);
console.log(`pairsWithChangedVerdict=${changedVerdict.length}`);
for (const c of changedVerdict) console.log('  ' + c.key.slice(0, 55) + ' -> ' + c.verdicts.join(' | '));
