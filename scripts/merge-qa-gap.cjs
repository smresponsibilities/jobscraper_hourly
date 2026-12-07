// scripts/merge-qa-gap.cjs — waits for the wrapper's inter-row gap (no Q-02
// child alive), merges the researched qaBank into candidate.json inside that
// window, verifies, and exits. One merge only.
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

function childCount() {
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "(Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'submit-verified-ready-jobs' }).ProcessId"],
      { encoding: 'utf8', timeout: 15000, windowsHide: true });
    return out.trim() ? 1 : 0;
  } catch { return 1; }
}

const deadline = Date.now() + 10 * 60 * 1000;
let merged = false;
(async () => {
while (Date.now() < deadline) {
  if (childCount() === 0) {
    const before = JSON.parse(fs.readFileSync('state/autoapply/portal-review/candidate.json', 'utf8'));
    const beforeCount = Object.keys(before.qaBank || {}).length;
    execFileSync('node', [path.join('scripts', 'research-expand-qa.cjs')], { timeout: 60000, windowsHide: true });
    const after = JSON.parse(fs.readFileSync('state/autoapply/portal-review/candidate.json', 'utf8'));
    const afterCount = Object.keys(after.qaBank || {}).length;
    fs.writeFileSync('out/qa-merge-gap.json', JSON.stringify({ at: new Date().toISOString(), beforeCount, afterCount }));
    console.log(`merged in gap: qaBank ${beforeCount} -> ${afterCount}`);
    merged = true;
    break;
  }
  await new Promise(r => setTimeout(r, 2000));
}
if (!merged) { console.log('no gap found in 10 min'); process.exit(1); }
})().catch(e => { console.error('fatal: ' + (e && e.message || e)); process.exit(1); });
