// scripts/p8-correlate.cjs — P8 correlation artifact (read-only, 2026-12-07):
// correlate the wrapper PID -> Q-02 child PID -> owner-token registry entries
// -> live browser roots (parent PID + creation time), per the T5 token
// registry. Writes out/workhorse-p8-correlation.json. Never terminates anything.
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

function psJson(cmd) {
  try {
    return JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd + ' | ConvertTo-Json -Depth 4 -Compress'], { encoding: 'utf8', timeout: 20000, windowsHide: true }) || 'null');
  } catch (e) { return { error: e.message }; }
}

const nodes = psJson("Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'submit-100|submit-verified-ready-jobs' } | Select-Object ProcessId,ParentProcessId,CreationDate,CommandLine");
const nodesArr = Array.isArray(nodes) ? nodes : (nodes ? [nodes] : []);
const chrome = psJson("Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | Select-Object ProcessId,ParentProcessId,CreationDate");
const chromeArr = Array.isArray(chrome) ? chrome : (chrome ? [chrome] : []);

let registry = [];
const regPath = 'state/autoapply/browser-owner-registry.jsonl';
try {
  registry = fs.readFileSync(regPath, 'utf8').trim().split(/\r?\n/).filter(Boolean)
    .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).slice(-20);
} catch {}

const nodeInfo = nodesArr.map(n => ({
  pid: n.ProcessId,
  parent: n.ParentProcessId,
  started: n.CreationDate,
  role: /submit-verified-ready-jobs/.test(n.CommandLine || '') ? 'q02-child' : (/submit-100/.test(n.CommandLine || '') ? 'wrapper' : 'other'),
  job: (n.CommandLine || '').match(/--job (\S+)/) ? (n.CommandLine.match(/--job (\S+)/)[1]) : null,
}));

const roots = chromeArr.filter(c => !/--type=/.test(c.CommandLine || '')).map(c => {
  const parent = nodeInfo.find(n => n.pid === c.ParentProcessId);
  return {
    rootPid: c.ProcessId,
    parentPid: c.ParentProcessId,
    createdAt: c.CreationDate,
    parentRole: parent ? parent.role : (chromeArr.some(x => x.ProcessId === c.ParentProcessId) ? 'chrome-child-parent' : 'non-automation-parent'),
    owningWorker: parent ? parent.pid : null,
    job: parent ? parent.job : null,
    registryTokensForParent: registry.filter(r => r.workerPid === c.ParentProcessId).length,
  };
});

const out = {
  at: new Date().toISOString(),
  automationNodes: nodeInfo,
  chromeRoots: roots,
  chromeTotalProcs: chromeArr.length,
  registryRecent: registry.slice(-5),
};
fs.writeFileSync('out/workhorse-p8-correlation.json', JSON.stringify(out, null, 2));
console.log('nodes=' + nodeInfo.length + ' roots=' + roots.length + ' chromeTotal=' + chromeArr.length);
for (const r of roots) console.log('  root ' + r.rootPid + ' <- parent ' + r.parentPid + ' (' + r.parentRole + (r.job ? ' job ' + String(r.job).slice(-6) : '') + ')');
