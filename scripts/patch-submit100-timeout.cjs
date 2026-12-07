// scripts/patch-submit100-timeout.cjs — one-shot patcher (2026-12-07):
// inserts the per-attempt hard timeout into scripts/submit-100.cjs.
// Removes itself conceptually; kept for the results record.
const fs = require('node:fs');
const file = 'scripts/submit-100.cjs';
let src = fs.readFileSync(file, 'utf8');
const anchor = "child.on('error',err=>resolve({code:1,outcomeLine:err.message,logText:''}));";
const replacement = [
  "// P3/P8: a hung attempt (Zimperium lever rows froze 14+ min past the HITL",
  "// popup budget) must not block the serial batch forever.",
  "let timedOut = false;",
  "const timer = setTimeout(() => {",
  "  timedOut = true;",
  "  log(`attempt hard timeout (${ATTEMPT_TIMEOUT_MS / 1000}s); killing child tree for ${cand.id}`);",
  "  try { execFileSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { timeout: 15000, windowsHide: true }); } catch (e) { log(`taskkill failed for ${child.pid}: ${e && e.message}`); }",
  "}, ATTEMPT_TIMEOUT_MS);",
  "child.on('error',err=>{ clearTimeout(timer); resolve({code:1,outcomeLine:err.message,logText:''}); });",
].join('\n');
if (!src.includes(anchor)) { console.error('anchor 1 not found'); process.exit(1); }
src = src.replace(anchor, replacement);
const exitAnchor = "resolve({ code, outcomeLine: outcomeLine.trim().slice(0, 250), logText });";
const exitReplacement = "clearTimeout(timer);\n        resolve({ code, outcomeLine: outcomeLine.trim().slice(0, 250), logText, timedOut });";
if (!src.includes(exitAnchor)) { console.error('anchor 2 not found'); process.exit(1); }
src = src.replace(exitAnchor, exitReplacement);
fs.writeFileSync(file, src);
console.log('patched');
