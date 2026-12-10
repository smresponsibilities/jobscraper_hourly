// scripts/goal-status.mjs — GOAL-AI-ENGINEERING campaign tracker (2026-12-08).
// One status line: applied-count progress toward the +200 goal, plus whether
// the submit loop (gate + wrapper) is alive. Read-only; never mutates the DB.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const GOAL_DELTA_FALLBACK = 200;
const GOAL_FILE = 'out/goal-campaign.json';
const DB_PATH = 'state/autoapply/portal-review/queue.sqlite';

const db = new DatabaseSync(DB_PATH, { readOnly: true });
let applied = 0;
// SQLITE_BUSY retry (2026-12-08): the gate/wrapper/drain hold write locks in
// bursts; even read-only opens fail with errcode 261 while a transaction is
// mid-flight. Same bounded pattern as the reconcile scripts.
for (let attempt = 1; attempt <= 4; attempt++) {
  try {
    applied = Number(db.prepare("SELECT count(*) AS n FROM applications WHERE status = 'applied'").get()?.n ?? 0);
    break;
  } catch (err) {
    if (attempt === 4) throw err;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500);
  }
}
try { db.close(); } catch {}

if (!fs.existsSync(GOAL_FILE)) {
  fs.writeFileSync(GOAL_FILE, JSON.stringify({
    startApplied: applied,
    goalDelta: GOAL_DELTA_FALLBACK,
    targetApplied: applied + GOAL_DELTA_FALLBACK,
    createdAt: new Date().toISOString(),
  }, null, 2) + '\n');
}
const goal = JSON.parse(fs.readFileSync(GOAL_FILE, 'utf8'));
const GOAL_DELTA = Number(goal.goalDelta || GOAL_DELTA_FALLBACK);
const target = Number(goal.targetApplied || Number(goal.startApplied) + GOAL_DELTA);
const done = Math.max(0, applied - Number(goal.startApplied));

let gate = 'DOWN', wrapper = 'DOWN';
try {
  // No WQL filter and no embedded double quotes: PowerShell strips single
  // quotes from bare arguments passed through node spawn, which turns
  // `Name='node.exe'` into invalid WQL. Where-Object keeps the quotes intact.
  const procs = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' } | Select-Object -ExpandProperty CommandLine"], { encoding: 'utf8', timeout: 25000, windowsHide: true });
  gate = /prove-100/.test(procs) ? 'UP' : 'DOWN';
  wrapper = /submit-100\.cjs/.test(procs) ? 'UP' : 'DOWN';
} catch (err) {
  console.error(`proc-scan error: ${err instanceof Error ? err.message : String(err)}`);
  gate = wrapper = 'UNKNOWN';
}

const remaining = Math.max(0, target - applied);
console.log(`GOAL applied=${applied} target=${target} progress=${done}/${GOAL_DELTA} remaining=${remaining} gate=${gate} wrapper=${wrapper}`);
if (done >= GOAL_DELTA) console.log('GOAL_REACHED');
