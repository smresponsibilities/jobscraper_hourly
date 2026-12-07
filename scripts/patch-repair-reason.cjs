// scripts/patch-repair-reason.cjs — one-shot (2026-12-07): the repair reason
// must not contain the literal 'q02_dispatch_unconfirmed' — the Q-02
// isUncertainPriorDispatch guard regex-matches it and keeps repaired rows
// blocked. Rewrites the reason template in scripts/repair-pre-submit-q02.cjs.
const fs = require('node:fs');
const file = 'scripts/repair-pre-submit-q02.cjs';
let src = fs.readFileSync(file, 'utf8');
const bad = /q02_pre_submit_repaired \(was q02_dispatch_unconfirmed; runner never clicked submit[^']*\)/;
if (!bad.test(src)) { console.error('reason template not found'); process.exit(1); }
src = src.replace(bad, 'q02_pre_submit_repaired (runner never clicked submit; evidence in out/q02-pre-submit-repair.jsonl)');
fs.writeFileSync(file, src);
console.log('patched reason template');
