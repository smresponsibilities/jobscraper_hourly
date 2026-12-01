import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const hoursIdx = args.indexOf('--hours');
const hours = Math.max(0.25, Number(hoursIdx >= 0 ? args[hoursIdx + 1] : args[0]) || 12);
const rhPath = path.resolve('state/autoapply/portal-review/run-history.jsonl');

const nowMs = Date.now();
const curStartMs = nowMs - hours * 3600_000;
const prevStartMs = nowMs - 2 * hours * 3600_000;

interface RunEntry {
  provider?: string; company?: string; title?: string; url?: string;
  status?: string; reason?: string; lastVerifiedProgress?: string;
  durationMs?: number; fieldsFilled?: number; fieldsFound?: number;
  receiptVerified?: boolean; finishedAt?: string; startedAt?: string;
}

const curRows: RunEntry[] = [];
const prevRows: RunEntry[] = [];

if (fs.existsSync(rhPath)) {
  const lines = fs.readFileSync(rhPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as RunEntry;
      const t = Date.parse(r.finishedAt || r.startedAt || '');
      if (!Number.isFinite(t)) continue;
      if (t >= curStartMs && t <= nowMs + 60_000) curRows.push(r);
      else if (t >= prevStartMs && t < curStartMs) prevRows.push(r);
    } catch {}
  }
}

const applied = curRows.filter(r => r.status === 'applied' || r.status === 'submitted');
const errKey = (r: RunEntry) => `[${r.provider || 'unknown'}] ${r.status || '?'} :: ${(r.reason || r.lastVerifiedProgress || 'unknown').slice(0, 95)}`;

const countErrors = (rows: RunEntry[]) => {
  const m = new Map<string, number>();
  for (const r of rows) {
    if (r.status === 'applied' || r.status === 'submitted' || r.status === 'skipped') continue;
    const k = errKey(r);
    m.set(k, (m.get(k) || 0) + 1);
  }
  return m;
};

const curErrs = countErrors(curRows);
const prevErrs = countErrors(prevRows);

const newErrs: Array<[string, number]> = [];
const oldErrs: Array<[string, number, number]> = [];
const resolvedErrs: Array<[string, number]> = [];

for (const [k, c] of curErrs.entries()) {
  const p = prevErrs.get(k) || 0;
  if (p === 0) newErrs.push([k, c]);
  else oldErrs.push([k, c, p]);
}
for (const [k, p] of prevErrs.entries()) {
  if (!curErrs.has(k)) resolvedErrs.push([k, p]);
}

newErrs.sort((a, b) => b[1] - a[1]);
oldErrs.sort((a, b) => b[1] - a[1]);
resolvedErrs.sort((a, b) => b[1] - a[1]);

const pct = (arr: number[], q: number) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((s.length - 1) * q))]!;
};

console.log(`=================================================================`);
console.log(`AUTOAPPLY AUDIT WINDOW: LAST ${hours}h (vs prior ${hours}h)`);
console.log(`Current: ${curRows.length} attempts | ${applied.length} applied (${curRows.length ? ((applied.length / curRows.length) * 100).toFixed(1) : '0.0'}%)`);
console.log(`Prior:   ${prevRows.length} attempts | ${prevRows.filter(r => r.status === 'applied' || r.status === 'submitted').length} applied`);
console.log(`=================================================================`);

console.log(`\n--- 1. APPLICATIONS FILLED / APPLIED (${applied.length}) ---`);
for (const r of [...applied].reverse().slice(0, 40)) {
  const sec = ((r.durationMs || 0) / 1000).toFixed(1);
  console.log(`  [${r.provider}] ${r.company} — ${r.title} | ${sec}s | fields=${r.fieldsFilled ?? 0}/${r.fieldsFound ?? 0} | receipt=${r.receiptVerified ? 'YES' : 'no'} | ${(r.finishedAt || r.startedAt || '').slice(11, 19)}Z`);
}

console.log(`\n--- 2. NEW ERRORS (appeared in last ${hours}h, 0 in prior ${hours}h) ---`);
if (!newErrs.length) console.log('  (none)');
for (const [k, c] of newErrs.slice(0, 15)) console.log(`  +${c}  ${k}`);

console.log(`\n--- 3. PERSISTENT / OLD ERRORS (both windows) ---`);
if (!oldErrs.length) console.log('  (none)');
for (const [k, c, p] of oldErrs.slice(0, 20)) {
  const diff = c - p;
  const tag = diff > 0 ? `+${diff}` : `${diff}`;
  console.log(`  ${c}x (was ${p}x, ${tag})  ${k}`);
}

console.log(`\n--- 4. RESOLVED ERRORS (seen in prior ${hours}h, 0 in last ${hours}h) ---`);
if (!resolvedErrs.length) console.log('  (none)');
for (const [k, p] of resolvedErrs.slice(0, 15)) console.log(`  0x (was ${p}x)  ${k}`);

console.log(`\n--- 5. ATS DURATION & TIMEOUT HEALTH (last ${hours}h) ---`);
const byAts = new Map<string, RunEntry[]>();
for (const r of curRows) {
  const k = r.provider || 'unknown';
  if (!byAts.has(k)) byAts.set(k, []);
  byAts.get(k)!.push(r);
}
for (const [ats, rows] of [...byAts.entries()].sort((a, b) => b[1].length - a[1].length)) {
  const durs = rows.map(r => (r.durationMs || 0) / 1000).filter(x => x > 0);
  const ok = rows.filter(r => r.status === 'applied' || r.status === 'submitted').length;
  const wd = rows.filter(r => /watchdog|timeout|cancelled/i.test(r.reason || '')).length;
  console.log(`  ${ats.padEnd(16)} n=${String(rows.length).padEnd(4)} ok=${String(ok).padEnd(3)} p50=${pct(durs, 0.5).toFixed(0)}s p95=${pct(durs, 0.95).toFixed(0)}s max=${pct(durs, 1).toFixed(0)}s timeouts=${wd}`);
}

const gapPath = path.resolve('out/field-gaps.jsonl');
if (fs.existsSync(gapPath)) {
  const counts = new Map<string, number>();
  for (const line of fs.readFileSync(gapPath, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      const t = Date.parse(rec.ts || '');
      if (Number.isFinite(t) && t < curStartMs) continue;
      for (const f of rec.failedActions || []) {
        const k = `[${rec.ats}] ${(f.question || '').slice(0, 70)} (${f.error || 'failed'})`;
        counts.set(k, (counts.get(k) || 0) + 1);
      }
      for (const d of rec.domGapFields || []) {
        if (!d.invalid) continue;
        const k = `[${rec.ats}] INVALID ${d.tag}[${d.type}] "${(d.label || d.name || '').slice(0, 65)}"`;
        counts.set(k, (counts.get(k) || 0) + 1);
      }
    } catch {}
  }
  console.log(`\n--- 6. TOP CAPTURED FIELD GAPS (out/field-gaps.jsonl, last ${hours}h) ---`);
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20);
  if (!top.length) console.log('  (none captured yet in this window)');
  for (const [k, c] of top) console.log(`  ${c}x  ${k}`);
}
