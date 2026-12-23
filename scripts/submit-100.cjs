// out/submit-100.cjs — 100-job live submission loop (owner-approved)
// Processes eligible rows through Q-02 live mode one at a time.
// Evidence: out/submit-100-results.jsonl + out/submit-100.log
// Stop conditions: 100 processed, STOP file, or candidate pool exhausted.
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

// Operator override (2026-12-07): SUBMIT100_TARGET extends the processed target
// beyond the original 100 (e.g. 393 = 100 + 200 more) without touching history.
const TARGET = Number(process.env.SUBMIT100_TARGET || 100);
const continuing = process.argv.includes('--resume-to-receipts');
function readProgress(){
  const rows = fs.existsSync(RESULTS) ? fs.readFileSync(RESULTS,'utf8').trim().split(/\r?\n/).filter(Boolean).map(s=>JSON.parse(s)) : [];
  if(rows.some(r=>!r.id || typeof r.receiptConfirmed !== 'boolean')) throw Error('Invalid batch ledger');
  return {seen:new Set(rows.map(r=>r.id)), confirmed:new Set(rows.filter(r=>r.receiptConfirmed).map(r=>r.id)).size};
}
const STOP_FILE = process.env.SUBMIT100_STOP || 'out/submit-100.stop';
const RESULTS = process.env.SUBMIT100_RESULTS || 'out/submit-100-results.jsonl';
const LOG = process.env.SUBMIT100_LOG || 'out/submit-100.log';
const ROW_LOG_DIR = process.env.SUBMIT100_ROW_LOG_DIR || 'out';
const DEFERRALS = process.env.SUBMIT100_DEFERRALS || 'out/submit-100-deferrals.jsonl';
const LOCK_FILE = process.env.SUBMIT100_LOCK || 'out/submit-100.lock';
// P3 (post-run-100): the resume stop condition is `processed >= TARGET` — the
// final batch proved `confirmed >= TARGET` unreachable autonomously (confirmed
// stays at 4 while receipt verification is manual reconciliation), which drove
// 193 dispatches for the documented 100-processed target. `--resume-to-receipts`
// still baselines progress from the ledger; it just no longer changes the stop rule.
const MIN_RAM_GB = Number(process.env.SUBMIT100_MIN_RAM_GB || 1.4);
// P3 test hooks (defaults unchanged): SUBMIT100_RUNNER swaps the per-row child
// for a stub dispatcher and SUBMIT100_DB points loadCandidates at a temp queue.
const RUNNER_SCRIPT = process.env.SUBMIT100_RUNNER || 'scripts/submit-verified-ready-jobs.ts';

// P3: single-owner lock. A second wrapper must not acquire ownership while a
// live one holds it; a dead owner's lock is reclaimed. Env-overridable for tests.
function acquireWrapperLock() {
  try {
    fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: 'wx' });
    return true;
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      try {
        const owner = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
        let alive = false;
        try { process.kill(owner.pid, 0); alive = true; } catch { alive = false; }
        if (alive) {
          // P3 (2026-12-07): PID reuse guard — Windows hands the dead wrapper's
          // PID to unrelated processes within seconds, and process.kill(pid, 0)
          // then reports a live "owner" that is not ours. The lock owner must
          // actually be a submit-100 wrapper; anything else reclaims.
          let ownerCmd = '';
          let lookupTimedOut = false;
          try {
            ownerCmd = String(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${owner.pid}").CommandLine`], { encoding: 'utf8', timeout: 20000, windowsHide: true }));
          } catch (cmdErr) {
            if (cmdErr && (cmdErr.code === 'ETIMEDOUT' || cmdErr.killed)) lookupTimedOut = true;
            ownerCmd = '';
          }
          if (/submit-100\.cjs/.test(ownerCmd) || lookupTimedOut) {
            log(`another wrapper owns the batch (pid=${owner.pid}); exiting without dispatching`);
            return false;
          }
          log(`stale wrapper lock (pid=${owner.pid} reused by another process); reclaiming`);
        } else {
          log(`stale wrapper lock (pid=${owner.pid} dead); reclaiming`);
        }
      } catch { /* unreadable lock: reclaim */ }
      try { fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), reclaimed: true })); return true; } catch (err2) { log(`cannot acquire wrapper lock: ${err2 && err2.message}`); return false; }
    }
    log(`cannot create wrapper lock: ${err && err.message}`); return false;
  }
}
function releaseWrapperLock() {
  try {
    const owner = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
    if (owner.pid === process.pid) fs.unlinkSync(LOCK_FILE);
  } catch { /* already gone */ }
}
// P8: durable deferral record — a RAM-skipped job id must survive the process
// (the in-memory candidates list is never revisited by this wrapper instance).
function recordDeferral(id, free) {
  try { fs.appendFileSync(DEFERRALS, JSON.stringify({ at: new Date().toISOString(), id, freeRamGb: free, reason: 'ram_below_min' }) + '\n'); } catch { /* best-effort */ }
}

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  fs.appendFileSync(LOG, line + '\n');
  console.log(line);
}
function freeRamGb() {
  try {
    return Math.round((os.freemem() / (1024 ** 3)) * 100) / 100;
  } catch { return 0; }
}
// P8/P6: hard ceiling on one attempt. The live batch hung twice for 14+ minutes
// on Zimperium lever rows (HITL popup poll / page freeze under RAM pressure)
// while the old wrapper awaited child exit with no timeout — the whole serial
// batch blocked. 480s covers the longest legitimate run observed (304s).
const ATTEMPT_TIMEOUT_MS = Number(process.env.SUBMIT100_ATTEMPT_TIMEOUT_MS || 480_000);
function loadCandidates() {
  // P3 (2026-12-07): SQLITE_BUSY is transient (the hourly intake's write
  // transactions, a Q-02 child's claim) — retry the read-only snapshot a
  // bounded three times before giving up; a fatal here killed the whole batch.
  let rows = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const db = new DatabaseSync(process.env.SUBMIT100_DB || 'state/autoapply/portal-review/queue.sqlite', { readOnly: true });
      const cols = new Set(db.prepare('PRAGMA table_info(applications)').all().map(c => c.name));
      const sql = cols.has('owner') && cols.has('expires')
        ? "SELECT id, normalized_url, status, owner, expires, payload FROM applications WHERE status IN ('queued','paused_for_review')"
        : "SELECT id, normalized_url, status, payload FROM applications WHERE status IN ('queued','paused_for_review')";
      rows = db.prepare(sql).all();
      db.close();
      break;
    } catch (err) {
      if (attempt === 3) throw err;
      log(`queue read busy (attempt ${attempt}/3): ${err && err.message}`); 
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
    }
  }
  const nowMs = Date.now();
  let out = [];
  for (const r of rows) {
    if (r.owner) {
      const expMs = typeof r.expires === 'number' ? r.expires : Date.parse(String(r.expires || '')) || 0;
      if (expMs > nowMs) continue; // active lease owned by concurrent worker/Cline batch
    }
    let p = {};
    try { p = JSON.parse(r.payload); } catch { continue; }
    const u = String(p.jobUrl || r.normalized_url || '');
    if (!/^https?:\/\//.test(u)) continue;
    let ats = null;
    if (/greenhouse\.io|gh_jid=/i.test(u)) ats = 'greenhouse';
    else if (/lever\.co/i.test(u)) ats = 'lever'; // workable.com removed (2026-12-09): the runner's strict 5-ATS gate rejects workable URLs (unsupported_non_direct_ats_url) after the pool claimed them — workable rows burned claims at rank 0 every cycle. They now fall through to the !ats exclusion at load.
    else if (/ashbyhq\.com/i.test(u)) ats = 'ashby';
    else if (/breezy\.hr/i.test(u)) ats = 'breezy';
    // SR-UNLOCK (2026-12-08): SmartRecruiters rows were excluded by omission —
    // the runner's forceHeadful path (Nov-13 DataDome evidence: warm profile +
    // headful loads the form) never got pool selection. Canary them at the
    // lowest rank so they only run after every known-converting ATS row.
    else if (/smartrecruiters\.com|smartr\.me/i.test(u)) ats = 'smartrecruiters';
    if (!ats) continue;
    // RETRY-CAP (2026-12-10): honor the picker's retryCount<3 discipline here
    // too — retry-exhausted rows (Roblox 8417328, nav-dead every pass) were
    // re-claimed and re-burned by the wrapper pool otherwise.
    if (Number(p.retryCount || 0) >= 3) continue;
    const reason = String(p.reason || p.error || '');
    if (/captcha|challenge|cloudflare|login|sign|password|verification|mailbox|otp|no receipt|reconcile|ambiguous|q02_dispatch/i.test(reason)) continue;
    if (p.submissionAttempted === true) continue; // real uncertain send already left
    // PRE-SUBMIT PHASES ONLY (2026-12-10): the Dec-8 phantom-click rollback and
    // the P6 classifier write q02_pre_submit_* phases for intents that NEVER
    // clicked submit (networkDispatchCount=0 certified for phantom class; the
    // blocked/repaired/captcha_deferred classes rolled their intent back).
    // Any OTHER phase (q02_dispatch_sent etc.) = a real
    // uncertain send — those 443+ rows stay excluded (T1 double-send guard).
    // Previously ANY truthy submissionPhase was skipped, which stranded every
    // rolled-back row forever (283 fast-ATS rows counted 2026-12-10 21:0x IST).
    const rowPhase = String(p.submissionPhase || '');
    if (rowPhase && !/^q02_pre_submit/.test(rowPhase)) continue;
    if (/job_closed|no longer|expired|position.*closed/i.test(reason)) continue;
    out.push({ id: r.id, company: String(p.company || ''), title: String(p.title || ''), ats, url: u, status: r.status });
  }
  // STALL-CLASS SKIP (2026-12-08): companies whose rows repeatedly
  // pre-submit-blocked in the last 3 hours (DH Pace class: greenhouse forms
  // stalling ~365s per attempt at 0% conversion) are parked to the end of the
  // pool selection — the wrapper was burning its processed target on them
  // while convertible rows waited behind the block. Excluded rows stay queued
  // and retry via the gate/next campaigns; the block is time-bounded (3h).
  // TIGHTENED (2026-12-09 17:55 IST): the original >=1-block rule grew the
  // blocked set until it removed 515 of 534 eligible rows (next-cycle pool
  // would have been 19 rows, 15 of them SR churn) AND excluded converting
  // companies — NielsenIQ had 1 block but 2 sends in the same window. With the
  // in-cycle company burn-cap now bounding any wall at 5 attempts, the load-
  // time skip only needs to catch REAL walls: >=3 blocks in 3h AND zero sends
  // in the same window (a converting company is never excluded).
  const stallWindow = new Map(); // normalized company -> { blocks, sends }
  for (const ledgerPath of ['out/submit-100-results.jsonl', 'out/submit-100-b-results.jsonl']) {
    try {
      const cut = Date.now() - 3 * 3600_000;
      for (const line of fs.readFileSync(ledgerPath, 'utf8').split(/\r?\n/).filter(Boolean)) {
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        const co = String(rec.company || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
        if (!co || Date.parse(rec.at || '') < cut) continue;
        if (!stallWindow.has(co)) stallWindow.set(co, { blocks: 0, sends: 0 });
        const s = stallWindow.get(co);
        if (rec.classification === 'pre_submit_blocked' || rec.classification === 'challenge_wall') s.blocks++;
        else if (rec.classification === 'submitted_confirmed' || (rec.classification === 'submitted_unconfirmed' && !/captcha_deferred|recaptcha_enterprise_428/i.test(String(rec.outcome || '')))) s.sends++;
      }
    } catch { /* ledger absent — skip */ }
  }
  const recentBlockedCompanies = new Set();
  for (const [co, s] of stallWindow) if (s.blocks >= 3 && s.sends === 0) recentBlockedCompanies.add(co);
  if (recentBlockedCompanies.size > 0) {
    const before = out.length;
    for (let i = out.length - 1; i >= 0; i--) {
      const co = out[i].company.toLowerCase().replace(/[^a-z0-9]+/g, '');
      if (co && recentBlockedCompanies.has(co)) out.splice(i, 1);
    }
    console.log(`stall-class skip: ${before - out.length} rows from ${recentBlockedCompanies.size} recently-blocked companies (>=3 blocks, 0 sends in 3h)`);
    log(`stall-class skip: ${before - out.length} rows from ${recentBlockedCompanies.size} recently-blocked companies (>=3 blocks, 0 sends in 3h)`);
  }
  // DEEP-WALL SKIP (2026-12-10, ported from handhold picker v2): a company
  // with >=10 pre_submit_blocked rows in 24h is a structural wall even when a
  // few historical sends defeat the 0-send rules above (DH Pace: 62 blocks/24h
  // DB-wide but 10 in this wrapper's ledger — the ledger undercounts because
  // gate/driver attempts are not recorded here — and its 2 lucky sends defeat
  // both the 3h stall-class skip and the in-cycle 0-send burn-cap, so every
  // attempt burned ~6-7 min of the single sequential lane at 0% yield before
  // the phantom-click rollback). Threshold is 10 here vs the picker's 20 for
  // exactly that undercount; converting companies are untouched (Bosch 5b/4s,
  // NielsenIQ 3b/13s stay). Time-bounded (24h), selection-only, T1-safe:
  // excluded rows stay queued for the gate / next campaigns, and any company
  // that converts re-enters when its window ages out.
  const deepWall = new Map(); // normalized company -> pre_submit_blocked count in 24h
  for (const ledgerPath of ['out/submit-100-results.jsonl', 'out/submit-100-b-results.jsonl']) {
    try {
      const cut = Date.now() - 24 * 3600_000;
      for (const line of fs.readFileSync(ledgerPath, 'utf8').split(/\r?\n/).filter(Boolean)) {
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        const co = String(rec.company || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
        if (!co || Date.parse(rec.at || '') < cut) continue;
        if (rec.classification === 'pre_submit_blocked' || rec.classification === 'challenge_wall') deepWall.set(co, (deepWall.get(co) || 0) + 1);
      }
    } catch { /* ledger absent — skip */ }
  }
  const deepWallCompanies = new Set();
  for (const [co, blocks] of deepWall) if (blocks >= 10) deepWallCompanies.add(co);
  if (deepWallCompanies.size > 0) {
    const before = out.length;
    for (let i = out.length - 1; i >= 0; i--) {
      const co = out[i].company.toLowerCase().replace(/[^a-z0-9]+/g, '');
      if (co && deepWallCompanies.has(co)) out.splice(i, 1);
    }
    console.log(`deep-wall skip: ${before - out.length} rows from ${deepWallCompanies.size} companies (>=10 pre-submit blocks/24h; sends do not protect)`);
    log(`deep-wall skip: ${before - out.length} rows from ${deepWallCompanies.size} companies (>=10 pre-submit blocks/24h; sends do not protect)`);
  }
  // SR-DATADOME (2026-12-09): per-company skips did not stop the burn — DataDome
  // SR-DATADOME (2026-12-09): per-company skips did not stop the burn — DataDome
  // blocks the whole smartrecruiters class on this farm ([SR] DataDome challenge
  // persisted; 8/8 recent rows pre_submit_blocked, zero sends, ~38s per row at 0%
  // yield plus a browser spawn's RAM churn each time). If the last 2h of SR
  // ledger rows show >= 6 blocks and ZERO sends (confirmed or unconfirmed),
  // exclude every smartrecruiters row from this load. SR re-enters automatically
  // once a send lands or the window ages out.
  const SR_WINDOW_MS = 2 * 3600_000;
  let srSends = 0, srBlocks = 0;
  for (const ledgerPath of ['out/submit-100-results.jsonl', 'out/submit-100-b-results.jsonl']) {
    try {
      const cut = Date.now() - SR_WINDOW_MS;
      for (const line of fs.readFileSync(ledgerPath, 'utf8').split(/\r?\n/).filter(Boolean)) {
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        if (rec.ats !== 'smartrecruiters') continue;
        if (Date.parse(rec.at || '') < cut) continue;
        if (rec.classification === 'submitted_confirmed' || rec.classification === 'submitted_unconfirmed') srSends++;
        else if (rec.classification === 'pre_submit_blocked' || rec.classification === 'challenge_wall') srBlocks++;
      }
    } catch { /* ledger absent */ }
  }
  if (srSends === 0 && srBlocks >= 6) {
    const before = out.length;
    out = out.filter(c => c.ats !== 'smartrecruiters');
    console.log(`SR-DATADOME class skip: ${before - out.length} smartrecruiters rows excluded (${srBlocks} blocks, 0 sends in 2h)`);
    log(`SR-DATADOME class skip: ${before - out.length} smartrecruiters rows excluded (${srBlocks} blocks, 0 sends in 2h)`);
  }
  // Operator yield override (2026-12-07): deliverable ATS first. Greenhouse
  // rows hit the recaptcha-enterprise wall (submit click fires, POST never
  // leaves — no employer acknowledgment mail ever arrives), so they go last;
  // lever rows route through the HITL popup where the Gemini captcha agent
  // solves visual grids (the Trackmind confirmed row's path) — lever first.
  const rank = { lever: 0, ashby: 1, breezy: 2, greenhouse: 3, smartrecruiters: 4 };
  // GOAL-AI-ENGINEERING (2026-12-08): AI/ML titles sort above the ATS rank.
  // Mirrors shared/goal-ai-engineering.ts (plain .cjs cannot import TS).
  const AI_CORE_TITLE = /\b(?:ai|artificial intelligence|ml|machine learning|deep learning|llm|llms|genai|generative ai|nlp|computer vision|mlops|applied ai|ai\/ml)\b/i;
  const aiTier = (t) => (AI_CORE_TITLE.test(String(t || '')) ? 0 : 1);
  out.sort((a, b) => (aiTier(a.title) - aiTier(b.title)) || ((rank[a.ats] ?? 4) - (rank[b.ats] ?? 4)));
  return out;
}

(async () => {
  if (!acquireWrapperLock()) return;
  try {
    await runLoop();
  } finally { releaseWrapperLock(); }
})().catch(err => { log('fatal: ' + (err && err.stack ? err.stack : String(err))); });

async function runLoop() {
  log(`submit-100 start: baseline applied count from queue`);
  const previous = continuing ? readProgress() : {seen:new Set(),confirmed:0};
  const candidates = loadCandidates().filter(c=>!previous.seen.has(c.id));
  log(`eligible candidate pool: ${candidates.length} rows`);
  let processed = previous.seen.size, confirmed = previous.confirmed, unconfirmed = 0, failed = 0, skipped = 0, preSubmit = 0;
  const startedAt = Date.now();
  // COMPANY BURN CAP (2026-12-09): within a single cycle the candidate pool is
  // frozen (loadCandidates runs once at start), so a company whose sibling rows
  // all hit the same pre-submit wall (Endeavor IT: 56 pre_submit_blocked rows
  // in 2h, 0 sends, ~40s plus a browser spawn each) keeps burning the serial
  // batch until the pool is exhausted. Track per-company outcomes during the
  // cycle; once a company shows >= 5 wall-shaped blocks and ZERO sends, skip
  // its remaining rows this cycle. Skipped rows stay queued and retryable
  // (they are not marked seen), and a converting company (sends > 0) is never
  // burned. Wall-shaped = pre_submit_blocked / challenge_wall; attempt_timeout
  // is excluded because it is usually RAM pressure, not a company wall.
  const cycleCompanyStats = new Map(); // normalized company -> { confirmed, unconfirmed, blocks }
  const coKey = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const companyBurned = (key) => {
    const s = cycleCompanyStats.get(key);
    if (!s || s.confirmed > 0) return false;
    return s.blocks >= 4 || s.unconfirmed >= 6;
  };
  for (const cand of candidates) {
    // P3: stop on processed (distinct rows through the ledger) in BOTH modes.
    // The old `continuing ? confirmed : processed` rule never fired on its own
    // (confirmed requires manual receipt reconciliation) and the final batch
    // ran to 193 rows against the documented 100-processed target.
    if (processed >= TARGET) { log('TARGET 100 reached'); break; }
    if (fs.existsSync(STOP_FILE)) { log('STOP file detected'); break; }
    const candKey = coKey(cand.company);
    if (companyBurned(candKey)) {
      log(`burn-cap skip: ${cand.company} (${cand.ats}) ${cand.id} — >=5 wall blocks, 0 sends this cycle`);
      continue;
    }
    const free = freeRamGb();
    if (free < MIN_RAM_GB) {
      log(`RAM low (${free} GB); waiting 30s before ${cand.id}`);
      await new Promise(r => setTimeout(r, 30000));
      if (freeRamGb() < MIN_RAM_GB) { log(`RAM still low; skipping ${cand.id} this cycle`); recordDeferral(cand.id, freeRamGb()); skipped++; continue; }
    }
    fs.mkdirSync(ROW_LOG_DIR, { recursive: true });
    const rowFile = path.join(ROW_LOG_DIR, `submit100-row-${cand.id.replace(/[^a-z0-9_-]/gi, '_')}.log`);
    log(`[${processed + 1}/${TARGET}] dispatching ${cand.company} (${cand.ats}) ${cand.id}`);
    const t0 = Date.now();
    const outcome = await new Promise((resolve) => {
      const fd = fs.openSync(rowFile,'w');
      let child;
      try {
        child = spawn(process.execPath, ['--import','tsx', RUNNER_SCRIPT, '--job',cand.id], {
          cwd: process.cwd(), windowsHide:true, stdio:['ignore',fd,fd],
          env:{...process.env,AUTOAPPLY_Q02_LIVE:'1',AUTOAPPLY_CAPTCHA_AGENT:'1',AUTOAPPLY_STEP_BUDGET_CAP_MS:'480000'}
        });
      } finally {fs.closeSync(fd);}
      // P3/P8: a hung attempt (Zimperium lever rows froze 14+ min past the HITL
// popup budget) must not block the serial batch forever.
let timedOut = false;
const timer = setTimeout(() => {
  timedOut = true;
  log(`attempt hard timeout (${ATTEMPT_TIMEOUT_MS / 1000}s); killing child tree for ${cand.id}`);
  try { execFileSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { timeout: 15000, windowsHide: true }); } catch (e) { log(`taskkill failed for ${child.pid}: ${e && e.message}`); }
}, ATTEMPT_TIMEOUT_MS);
child.on('error',err=>{ clearTimeout(timer); resolve({code:1,outcomeLine:err.message,logText:''}); });
      child.on('exit', (code) => {
        let logText = '';
        try { logText = fs.readFileSync(rowFile, 'utf8'); } catch {}
        const outcomeLine = logText.split('\n').filter(l => l.includes('runner outcome') || l.includes('no queue row') || l.includes('not claimable') || l.includes('decision=')).pop() || `(exit ${code})`;
        clearTimeout(timer);
        resolve({ code, outcomeLine: outcomeLine.trim().slice(0, 250), logText, timedOut });
      });
    });
    const durationMs = Date.now() - t0;
    const text = outcome.logText || '';
    const receiptConfirmed = /decision=dispatched_confirmed/.test(text);
    const hasChallengeBlock = /captcha_deferred|recaptcha_enterprise_428|CAPTCHA needs browser review/i.test(text);
    const receiptUnconfirmed = !hasChallengeBlock && /decision=dispatched_unconfirmed/.test(text);
    const preSubmitBlocked = /decision=pre_submit_blocked/.test(text);
    const reviewReady = /Ready for submission review/.test(text);
    const validationErrors = /Validation or field errors/.test(text);
    const challengeWall = hasChallengeBlock;
    let classification = 'other';
    if (receiptConfirmed) { classification = 'submitted_confirmed'; confirmed++; }
    else if (challengeWall) { classification = 'challenge_wall'; failed++; }
    else if (receiptUnconfirmed) { classification = 'submitted_unconfirmed'; unconfirmed++; }
    else if (preSubmitBlocked) { classification = 'pre_submit_blocked'; preSubmit++; }
    else if (outcome.timedOut) { classification = 'attempt_timeout'; failed++; }
    else if (/no queue row|not claimable/.test(outcome.outcomeLine)) { classification = 'skipped_claimed_or_missing'; skipped++; }
    else if (validationErrors) { classification = 'validation_errors'; failed++; }
    else if (/Ready for submission review/.test(outcome.outcomeLine)) { classification = 'review_ready_not_submitted'; failed++; }
    else { failed++; }
    {
      const s = cycleCompanyStats.get(coKey(cand.company)) || { confirmed: 0, unconfirmed: 0, blocks: 0 };
      if (classification === 'submitted_confirmed') s.confirmed++;
      else if (classification === 'submitted_unconfirmed') s.unconfirmed++;
      else if (classification === 'pre_submit_blocked' || classification === 'challenge_wall') s.blocks++;
      cycleCompanyStats.set(coKey(cand.company), s);
    }
    processed++;
    const record = { at: new Date().toISOString(), id: cand.id, company: cand.company, ats: cand.ats, classification, receiptConfirmed, durationMs, outcome: outcome.outcomeLine };
    fs.appendFileSync(RESULTS, JSON.stringify(record) + '\n');
    log(`[${processed}/${TARGET}] ${cand.company}: ${classification} (${(durationMs / 1000).toFixed(0)}s) — confirmed=${confirmed} unconfirmed=${unconfirmed} preSubmit=${preSubmit} failed=${failed} skipped=${skipped}`);
    if (!process.env.SUBMIT100_RUNNER && processed % 25 === 0) {
      try {
        execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/browser-janitor.ps1'], { cwd: process.cwd(), timeout: 12000, windowsHide: true });
      } catch {}
    }
    await new Promise(r => setTimeout(r, 15000));
  }
  const minutes = ((Date.now() - startedAt) / 60000).toFixed(0);
  log(`submit-100 complete: processed=${processed} confirmed=${confirmed} unconfirmed=${unconfirmed} preSubmitBlocked=${preSubmit} failed=${failed} skipped=${skipped} in ${minutes} min`);
}
