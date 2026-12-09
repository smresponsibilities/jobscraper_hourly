// Legacy diagnostic entry point: strictly observation-only.
// PID/command-line matches and stale log times cannot establish ownership,
// prove a child is frozen, or authorize a new application submission.
const fs = require('node:fs');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const STATUS = 'out/loop-watch.json';
const POLL_MS = 30_000;
const CYCLE_MS = 10 * 60_000;

function age(file, now = Date.now()) {
  try { return Math.max(0, Math.round((now - fs.statSync(file).mtimeMs)/1000)); }
  catch { return null; }
}
function discover() {
  // This is a coarse diagnostic only; never persist command lines.
  const script = "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | ForEach-Object { if ($_.CommandLine -match 'submit-verified-ready-jobs') { 'child' } elseif ($_.CommandLine -match 'submit-100') { 'wrapper' } }";
  try {
    const output = execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{encoding:'utf8',timeout:15000,windowsHide:true});
    const lines = output.trim().split(/\r?\n/).filter(Boolean);
    if (lines.some(line => !['child','wrapper'].includes(line))) return null;
    return {children:lines.filter(line=>line==='child').length, wrappers:lines.filter(line=>line==='wrapper').length};
  } catch { return null; }
}
function observation({workers, logAgeSec, stop, freeRamMiB}) {
  let state = 'observed';
  if (stop) state = 'operator_stop';
  else if (!workers) state = 'discovery_unavailable';
  else if (workers.wrappers === 0) state = 'wrapper_not_observed';
  else if (logAgeSec === null || logAgeSec > 900) state = 'progress_unverified';
  return {state, workers, logAgeSec, freeRamMiB, actions:[], mode:'observe_only'};
}
async function main() {
  const deadline = performance.now() + CYCLE_MS;
  const snapshots = [];
  fs.mkdirSync('out',{recursive:true});
  while (performance.now() < deadline) {
    const snap = {at:new Date().toISOString(), ...observation({
      workers:discover(),logAgeSec:age('out/submit-100.log'),
      stop:fs.existsSync('out/submit-100.stop'),freeRamMiB:Math.floor(os.freemem()/1048576)
    })};
    snapshots.push(snap);
    if(snapshots.length>6) snapshots.shift();
    const temp = STATUS + '.' + process.pid + '.tmp';
    fs.writeFileSync(temp,JSON.stringify({at:snap.at,snapshots,last:snap},null,1));
    fs.renameSync(temp,STATUS);
    if(snap.state==='operator_stop') break;
    const wait = Math.min(POLL_MS, deadline-performance.now());
    if(wait>0) await new Promise(resolve=>setTimeout(resolve,wait));
  }
}
module.exports={observation,age};
if(require.main===module) main().catch(()=>{console.error('Observation unavailable; no worker action taken.');process.exitCode=1;});
