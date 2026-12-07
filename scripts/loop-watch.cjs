// scripts/loop-watch.cjs — 10-minute detached watcher (2026-12-07):
// polls the batch loop every 30s; auto-kills a frozen Q-02 child (row log
// silent >150s while the node is alive); relaunches the wrapper via the
// checkpoint script if it dies without a stop file. Writes one status
// snapshot per poll to out/loop-watch.jsonl (rewritten as JSON each cycle).
const fs = require('node:fs');
const { execFileSync, spawn } = require('node:child_process');

const ROOT = process.cwd();
const LOG = 'out/submit-100.log';
const STOP = 'out/submit-100.stop';
const STATUS = 'out/loop-watch.json';
const CYCLE_MS = 10 * 60 * 1000;
const POLL_MS = 30 * 1000;

function tail(file, n) {
  try { return fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).slice(-n); } catch { return []; }
}
function frozenSec(file) {
  try { return Math.round((Date.now() - fs.statSync(file).mtime.getTime()) / 1000); } catch { return -1; }
}
function activeChild() {
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'submit-verified-ready-jobs' } | ForEach-Object { \"$($_.ProcessId)|$($_.CommandLine)\" }"],
    { encoding: 'utf8', timeout: 15000, windowsHide: true });
  return out.trim().split(/\r?\n/).filter(Boolean).map(l => { const [pid, ...rest] = l.split('|'); return { pid: Number(pid), cmd: rest.join('|') }; });
}
function wrapperAlive() {
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'submit-100' -and $_.CommandLine -notmatch 'submit-verified-ready-jobs' } | ForEach-Object { \"$($_.ProcessId)\" }"],
      { encoding: 'utf8', timeout: 15000, windowsHide: true });
    return out.trim();
  } catch { return ''; }
}
function killPid(pid, reason) {
  try { execFileSync('taskkill', ['/T', '/F', '/PID', String(pid)], { timeout: 15000, windowsHide: true }); console.log(`killed ${pid}: ${reason}`); return true; }
  catch (e) { console.log(`kill failed ${pid}: ${e.message}`); return false; }
}

const snapshots = [];
(async () => {
const deadline = Date.now() + CYCLE_MS;
let actions = [];
while (Date.now() < deadline) {
  const snap = { at: new Date().toISOString(), logTail: tail(LOG, 2), children: [], wrapperPid: '', freeRamGb: null, actions: [] };
  try {
    const os = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
    snap.freeRamGb = Math.round((Number(os.trim()) / 1048576) * 100) / 100;
  } catch {}
  snap.wrapperPid = wrapperAlive();
  snap.children = activeChild();
  if (!fs.existsSync(STOP) && !snap.wrapperPid) {
    actions.push('wrapper dead; relaunching via checkpoint');
    try {
      spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/overnight-job-checkpoint.ps1'], { cwd: ROOT, detached: true, stdio: 'ignore' }).unref();
    } catch (e) { actions.push('relaunch spawn failed: ' + e.message); }
  }
  for (const child of snap.children) {
    const job = (child.cmd.match(/--job (\S+)/) || [])[1] || '';
    const rowFile = job ? `out/submit100-row-${job.replace(/[^a-z0-9_-]/gi, '_')}.log` : '';
    const frozen = rowFile ? frozenSec(rowFile) : -1;
    snap.children[snap.children.indexOf(child)].frozenSec = frozen;
    // The hardened wrapper kills at 480s; this watcher only acts above 560s
    // (i.e. when the wrapper itself has stalled) or on a wrapper-less orphan.
    if (frozen > 560 && !snap.wrapperPid) { if (killPid(child.pid, `orphan frozen ${frozen}s`)) actions.push(`killed orphan ${child.pid} (${frozen}s frozen)`); }
    else if (frozen > 900) { if (killPid(child.pid, `frozen ${frozen}s beyond wrapper`)) actions.push(`killed frozen child ${child.pid} (${frozen}s)`); }
  }
  snap.actions = actions;
  snapshots.push(snap);
  fs.writeFileSync(STATUS, JSON.stringify({ at: snap.at, snapshots: snapshots.slice(-6), last: snap }, null, 1));
  actions = [];
  if (Date.now() + POLL_MS <= deadline) await new Promise(r => setTimeout(r, POLL_MS));
}
console.log('watch cycle complete; snapshots=' + snapshots.length);
})().catch(e => { console.error('watch fatal: ' + (e && e.message || e)); process.exit(1); });
