# CHATGPT AUDIT HANDOFF — 2026-12-05 (paste this whole file; no tool calls needed to understand state)

You are auditing an autonomous job-application pipeline. Everything below is
verified fact with file paths. Do not re-derive it. Your job: find what we are
missing, audit the resume flow, and fix what is fixable without fabricating
data. All paths are absolute under D:\Jobscraper-next unless noted.

## MISSION AND THE ONLY METRIC THAT MATTERS

100 real, receipt-verified job submissions (aggregate, never resets). A submit
counts ONLY if: the runner observed a network receipt or confirmation DOM, or
the handhold flow recorded HANDHELD_SUBMITTED. Parked jobs never count.
Current aggregate: **9** (baseline 5 + 4 this session: Welo Global 15/15
verified submit, 3 ledger HANDHELD_SUBMITTED rows from drain conversions).

## ARCHITECTURE (8 pillars, data flows)

Full detail: docs/PIPELINE-FLOW-AUDIT-20261205.md. Short version:

- P1 Board sync: origin/main registry (ARRAY format) -> companies.json
  (14,567 boards). Fixed today: sync expected an object and silently merged
  nothing. scripts/verify-boards.py + scripts/add-verified-boards.py verify
  and add ATS tokens via public APIs (greenhouse boards-api, lever api/v0,
  ashby page). Added ashby/deel today.
- P2 Hunt: hourly bot scrapes board APIs -> queue.sqlite applications rows
  (status=queued). Queue now: 3,122 queued / 976 paused_for_review / 445
  applied. Supply is fine; the bottleneck is conversion.
- P3 Gate: scripts/prove-100-jobs.ts --mode=live --lanes=2
  --ats=greenhouse,lever,ashby,breezy (workday EXCLUDED: 0% conversion ever,
  300s/row, hundreds queued). Selection: host quarantine -> recaptcha-
  enterprise HTML prefilter (excluded 40 boards last run) -> resolved-session
  skip -> employer dedupe -> stringent-first sort. Clamps target to pool size.
- P4 Liveness sweep: HTTP checks, dead postings -> skipped_closed.
- P5 Fill: runner scan/annotate -> classify -> deterministic answers.ts rules
  -> widgets -> LLM resolver ONLY for unresolved remainder (GLM glm-5.3-flash
  first, gemini/groq fallback). All in src/autoapply/runner.ts (7,000+ lines).
- P6 Submit+receipt: submit click -> bounded receipt watch (network POST 2xx,
  DOM confirmation, form unmount) -> markApplied writes status=applied.
- P7 Handhold: paused rows -> out/pass-1-struck.jsonl -> scripts/drain-
  handholds.ts (lockfile-protected, receipt-class first) -> handhold-job.ts
  reruns with submit -> HANDHELD-OUTCOME.json verdicts -> out/pass-1-handheld
  .jsonl ledger. Named gaps (HANDHOLD-FAIL lines) become answers.ts rules.
- P8 Supervision: out/watchdog.ps1 (Task Scheduler 'jobscraper-watchdog',
  every 1 min): gate restart (0 procs, 3-min grace), drain start (RAM>=700MB),
  hub keep-alive, agent heartbeat. Cline CLI schedule 'jobscraper-handhold-
  poller' (sched_acc86a9c, free-inference/glm-5.3-flash, every 30 min,
  workspace D:\Jobscraper-next): gate care + drain care + ONE direct handhold
  per run + state file. Exactly ONE schedule exists now; an older tasks-tool
  schedule (DeepSeek, isolated workspace) was deleted — do not recreate it.

## CRITICAL CONTEXT (things that will bite you)

1. **.env is loaded by loadDotenv** (scripts/lib/load-dotenv.js) called in
   prove-100-jobs.ts, drain-handholds.ts, handhold-job.ts main(). Before
   2026-12-05 NOTHING loaded it — no mailbox, no model keys, anywhere. If you
   add a new entry script, call loadDotenv() first.
2. **BOM kills JSON.parse**: agents writing files with PowerShell Set-Content
   -Encoding UTF8 leave a BOM. loadProfile (src/autoapply/profile.ts) and
   handhold-job.ts entry parsing now strip it. scripts/strip-bom.py fixes
   existing files: python scripts/strip-bom.py <file.json>.
3. **RAM is 0.5-2.3GB free** depending on load. Gate runs 2 lanes now
   (was 3). The memory guard (src/autoapply/memory-guard.ts) retires lanes
   under pressure; gate keeps minimum 1 lane (a 0-lane recommendation caused
   silent exits — fixed with Math.max(1,...)).
4. **Never**: restart a live gate (0 prove-100 processes = dead, then
   restart); run two drains (drain.lock, 12-min TTL); run tsc in the poller
   timebox; fabricate any answer (park with the exact question text instead).
5. **Reddit/Indeed/Muse/Glassdoor/DuckDuckGo block scrapers and the fetch
   tool** (403/captcha). Scrapling (python, installed) with
   impersonate='chrome' gets 200s — see scripts/resume-research-scrape.py.
   Bing RSS (format=rss) returns localized junk. Wikipedia and web.archive.org
   work.
6. **Z.AI free tier (GLM glm-5.3-flash)**: /models works, chat completions
   429 persistently (quota or login missing). Failover handles it. Do not
   raise the rate limits — two rapid calls 429.
7. **MS Word is NOT installed** — DOCX->PDF goes through LibreOffice
   (C:\Program Files\LibreOffice\program\soffice.exe --headless --convert-to
   pdf). docx2pdf cannot work.

## WHAT WAS DONE TODAY (all committed on branch fix/job-filling-autopsy-20261204; 27 commits, tree clean)

Root causes fixed:
- .env never loaded (the big one — everything downstream was blind).
- handhold-job.ts main() auto-ran on import: every drain run also launched a
  rogue concurrent handhold AND could process.exit(3) the whole drain
  silently. Guarded to direct invocation.
- Duplicate drains double-processed entries (Sigmoid in two logs). Lockfile.
- Gate exited when pool < target (96 < 100 after workday exclusion). Clamps.
- Gate silent exit when memory guard recommended 0 lanes. Min 1 lane.
- loadProfile/handhold entry JSON.parse BOM crashes. Stripped/tolerated.
- Workday excluded from gate (96 rows x 300s x 0% conversion was starving
  every convertible board).

Conversion rules landed in src/autoapply/answers.ts (each from a named
HANDHOLD-FAIL gap, all grounded in candidate.json facts, zero fabrication):
- Skill-aware experience thresholds: "2+ years of JavaScript" and "at least
  3 years" compare skillYears[skill] or totalYearsExperience, answer
  truthfully (Welo class).
- Full-stack identity: "Are you a full stack developer?" -> Yes (React+Node
  +Express in skills).
- Conditional current-company: "Current company name, if you are currently
  employed" -> N/A when profile.currentCompany is Unemployed/empty.
- Bare "Summary"/"cSummary" textareas -> professional.summary or composed
  from experience/skills/education facts.
- PEP/government-position declarations -> No.
- Bonus-in-lakhs "(if applicable)" -> 0.
- Referral questions widened to any "were you referred" phrasing.
- DoorDash SMS/WhatsApp consent phrasing -> Yes (recruitmentPrivacyConsent).
Plus runner fixes: native-setter commit after every input.fill (React
controlled inputs), breezy radio-group prompt harvest, digit-normalized
retention for numeric fields, Ashby submitApplicationFormAction receipt shape,
post-submit 428 reason precedence, markApplied, single-page resume asserts.

Resume (state/autoapply/resumes/metric-edition/build.py is the single source;
9 role editions + MASTER; verified.json sha256; verified-edition.ts selects):
- Facts-only 2-line SUMMARY added (fresher best practice, ResumeGenius
  research).
- "101 Compose functions" slop deleted; "1,250+ journal entries" corrected to
  site-grounded 1,246+ daily logs; Days-of-Code achievement added.
- FAANG ATS concept keywords on all 9 role skill lines (from scraped
  Google/Amazon resume examples).
- scripts/resume-verify.py audits every edition PDF: single page, all
  sections, unique action verb per bullet (verbs == bullets), a number in
  every bullet, 39-phrase slop scan, no first person, CP1252 mojibake
  recovery for bullet parsing. ALL 9 PASS.
- pypdf gotcha: the bullet glyph extracts as CP1252 mojibake — re-encode
  cp1252, decode utf-8 or the bullet parse finds zero bullets.

## WHERE WE ARE LOOPING (the honest list)

1. **Gate runs complete in ~30-60 min** (56-96 rows after prefilters), exit,
   watchdog/poller relaunch — but the hunt refills slowly, so successive runs
   shrink (56 last). Pool exhaustion is the ceiling on submits/hour, not
   filling speed.
2. **Lever visual-grid captchas**: ~9 rows parked yesterday. The computer-use
   captcha agent (scripts/captcha-agent.mjs + hitl-popup.ts hook,
   AUTOAPPLY_CAPTCHA_AGENT=1 in .env) is WIRED but UNTESTED on a live grid —
   first occurrence will show [captcha-agent] lines in the logs. If vision
   misses tiles, tune the prompt or model (gemini-flash-lite-latest).
3. **Location typeahead quarantine** (Lever/GH "Current location*"): 5s field
   slice, suggestion-click never fires — the top unconverted class (~14 rows
   in the ledger named it). Needs suggestion-pick semantics instead of text
   fill.
4. **The 100 PARKED_UNRESOLVED rows** stay parked until their specific gaps
   get rules: personal essays (no facts exist — correctly ungroundable),
   pronouns (no fact), dependent conditionals (need parent-question context),
   Omnidian remaining fails (authorized-in-India Yes, live-in-India Yes,
   relocate-Bangalore Yes, English level, international experience — ALL
   groundable from candidate.json: workAuthorization + personal.country +
   applicationPreferences — RULES NOT YET WRITTEN).
5. **Ten submissionAttempted-no-receipt rows** need reconciliation before any
   retry (state/autoapply/reconciliation-report.json exists; read-only).

## YOUR FIRST ACTIONS (in order, no waste)

1. Read out/active-handhold-state.json + the latest 3 reports in
   C:\Users\sm\.cline\cron\reports\ (schedule sched_6f902e49 — recreated with
   a no-process-kill rule after GATE_EXIT -1 evidence tied gate deaths to
   poller runs).
2. Check gate: 0 prove-100 procs + log stale -> restart via
   out/start-gate-runF.cmd (Start-Process, return; never sleep >10s in a call).
3. Start the drain if idle and RAM >= 700MB.
4. PREEMPTIVE RULES ALREADY LANDED (answers.ts, 2026-12-05 evening): India
   work-auth without sponsorship, lives-in-India, relocate-to-India-city,
   English business fluency, additional-language specify, integrity/identity/
   multi-application acknowledgments, coding-challenge-48h, open-to-
   negotiation, customer-problem narrative routing. The Omnidian remaining
   fails + many parked classes now convert on rerun — the drain/poller will
   do it; do not write duplicates.
5. If a [captcha-agent] line appears in the logs, evaluate its solve rate;
   if vision fails repeatedly, try model gemini-2.0-flash or add a second
   screenshot after clicking.
6. NEVER: fabricate; count parked rows; run two drains; restart a live gate;
   KILL ANY PROCESS (a poller run doing that caused repeated silent gate
   deaths — GATE_EXIT -1 evidence in out/gate-exits.log); trust a schedule in
   C:\Users\sm\.cline\schedules (isolated workspace).

## TOOLBOX (details in docs/TOOLS-20261205.md)

- Scrapling (python): TLS-impersonation scraping — gets 200s where fetch
  gets 403 (Indeed/ResumeGenius/Novoresume/archive.org). impersonate='chrome'.
- desktop-computer-use MCP (D:\computerusemcp): Win32 UIA + screenshots +
  coordinate clicks; stdio JSON-RPC; client pattern in captcha-agent.mjs.
- pypdf: page-count + text extraction for resume verification.
- LibreOffice soffice --headless: DOCX->PDF (no MS Word on this machine).
- node:sqlite: read-only queue checks.
- loadDotenv / strip-bom.py: environment/file hygiene.
- Utilities: resume-verify.py (resume audit), verify-boards.py +
  add-verified-boards.py (outreach), resume-research-scrape.py (research),
  browser-memory.ps1 + audit-application-flow.mjs (npm run audit:applications).

## STATE SNAPSHOT (2026-12-05 ~19:55 IST - UPDATE THIS EVERY SESSION)

- **BACKLOG CLEARED**: all 145 struck entries have HANDHELD-OUTCOME.json
  (verified by the 19:18 poller run: "0 eligible of 145"). New handholds only
  happen when the gate produces NEW strikes from fresh queue rows.
- Gate: cycling normally - runs complete their clamped pool (~43-56 rows
  after prefilters), exit cleanly (exit code captured in out/gate-exits.log),
  watchdog relaunches within ~3 min. THIS IS NORMAL, not a failure. Pool size
  is hunt-refill-limited.
- Drain: cycles pending strikes; when it exits with "done.", the watchdog or
  the next poller restarts it if new strikes exist.
- Aggregate submits: 9 (3 ledger HANDHELD_SUBMITTED + Welo verified + baseline).
- Schedules: ONE (sched_86dad7a9, GLM glm-5.3-flash, every 30 min, no-kill
  rule in prompt). Watchdog: live, 1-min, hub keep-alive.
- Queue: 3,122 queued / 976 paused. Hunt refills hourly.
- Branch fix/job-filling-autopsy-20261204, 35+ commits today, tree clean,
  tsc + selftest + 156 unit tests green.
- RESOLVED: Morgan Stanley dates - user confirmed unemployed (Dec 2026, role
  ended Aug 2026); resume says "completed 1-year apprenticeship" (past tense
  correct); profile Unemployed correct; forms answer N/A for current company.
  No contradiction remains.

## SELF-AUDIT PROMPT (paste this after the handoff, or use standalone)

You are auditing an autonomous job-application pipeline on
D:\Jobscraper-next (branch fix/job-filling-autopsy-20261204). The pipeline
fills and submits job applications via headless browsers. Everything runs
locally — no cloud. Goal: 100 receipt-verified submissions. Current: 9.
Do NOT re-describe the architecture (docs/PIPELINE-FLOW-AUDIT-20261205.md).
Do NOT rebuild what works. Focus on what's broken.

### HOW TO AUDIT (in order, cheapest first)

STEP 1 — STATE (zero tool calls, just read):
- out/active-handhold-state.json: updatedAt > 1 hour old = loop stalled.
- out/gate-exits.log: -1 = external kill, 1 = normal completion.
- out/watchdog-heartbeat.log: last entry > 5 min old = watchdog stuck.

STEP 2 — LEDGERS (one command each):
- out/pass-1-struck.jsonl: line count vs lastStruckCount in state file.
  Growth = new strikes to handhold.
- out/pass-1-handheld.jsonl: grep HANDHELD_SUBMITTED = counted submits.
  grep PARKED_UNRESOLVED = failed conversions needing rules.

STEP 3 — ENGINES:
- Gate: node procs matching 'prove-100'. 0 = dead → restart via
  out/start-gate-runF.cmd (Start-Process cmd /c, return immediately).
- Drain: node procs matching 'drain-handholds'. 0 = idle. If pending
  strikes and RAM >= 700MB → start via out/start-drain-pass2.cmd.
- NEVER kill any process. NEVER run two drains. NEVER restart a live gate.

STEP 4 — CONVERSION AUDIT (the actual value-add):
- Read last 10 HANDHOLD-FAIL lines from out/pass-2-drain*.log.
- Classify each: GROUNDED (write answers.ts rule), UNGROUNDABLE (park),
  RUNNER BUG (fix runner.ts). After adding rules: tsc → selftest → commit
  → restart drain.

### WHAT TO DELEGATE BACK TO CLINE (token-saving)

ChatGPT should ANALYZE and DECIDE, then hand back a single instruction.
Do NOT run the pipeline yourself. Do NOT edit code unless you've read
the file first. Do NOT create schedules (one exists, it works).

For each finding, produce ONE of:
- RULE: "Add to answers.ts: regex X -> value Y, source key Z" (specific)
- RUNNER-FIX: "Change line N in runner.ts: replace X with Y" (specific)
- PARK: "Question Q has no grounded fact; park with exact text" (correct)
- RELAUNCH: "Gate/drain is dead; run out/start-gate-runF.cmd" (action)
- SKIP: "Working correctly, no action" (confirmation)

This costs 10 tokens instead of 5000. The Cline agent (GLM) executes it.

### TOKEN-SAVING RULES FOR THE AUDITOR

1. Do NOT read the full runner.ts (7,000 lines). Use grep to find the
   relevant section, read ±20 lines around it.
2. Do NOT read the full answers.ts (124KB). Search for the question text
   or the canonical_intent to find the relevant rule block.
3. Do NOT re-run the full test suite unless you changed src/ code. The
   selftest takes ~30s; unit tests ~3 min.
4. Do NOT scrape the same sites again. The research is in
   out/resume-research/ (12+ sources already scraped).
5. Do NOT rebuild resumes unless build.py changed. The verified.json
   hashes guarantee integrity.

### THE AUDIT CHECKLIST (what to verify, in order)

□ .env loaded: python -c "import json; print(json.load(open('state/autoapply/portal-review/candidate.json'))['personal']['email'])" — if it fails, loadDotenv is broken
□ Gate running: Get-CimInstance Win32_Process | Where CommandLine -match 'prove-100' — if 0, restart
□ Drain running: Get-CimInstance Win32_Process | Where CommandLine -match 'drain-handholds' — if 0 and pending strikes exist, start
□ No BOM: python scripts/strip-bom.py candidate.json — should say "no BOM"
□ No slop in resumes: python scripts/resume-verify.py — should be all PASS
□ No -1 exits in the last hour: type out/gate-exits.log — -1 = external kill
□ No repeated verbs: python scripts/resume-verify.py — REPEATED VERB = fail
□ GLM resolver working: check for [llm-field-resolver] zai/ lines in drain logs
□ No duplicate schedules: cline schedule list — exactly 1

### THE 10 THINGS THAT HAVE ALREADY BROKEN (do not re-break)

1. .env not loaded → blind pipeline (fixed with loadDotenv)
2. handhold-job.ts auto-ran on import → rogue handholds + drain death
3. Duplicate drains → double-processing → Sigmoid in two logs
4. Gate exit on pool < target → 96 < 100 killed the loop
5. Memory guard 0-lane recommendation → silent exit
6. BOM in candidate.json → drain crashed on loadProfile
7. External TerminateProcess killed gate (GATE_EXIT -1) → poller was the killer
8. Strict retainedText rejected reformatted salary → Falkonry 23/23 park
9. Workday in gate → 96 rows × 300s × 0% conversion starved everything
10. LLM resolver chain had zai LAST → free-router answered before GLM

### THE 5 THINGS STILL BROKEN (fix these next)

1. Location typeahead quarantine (~14 rows) — ArrowDown+Enter added but
   untested on a live grid; if it doesn't work, the fix is to click the
   suggestion element instead of pressing keys.
2. Lever visual-grid captcha agent — wired but untested; first live grid
   will show [captcha-agent] lines. If vision fails, the popup still
   waits for a human (graceful fallback).
3. Omnidian remaining fails — work-auth Yes, live-in-India Yes,
   relocate-Bangalore Yes, English level, international experience —
   all groundable from candidate.json but RULES NOT YET WRITTEN for
   the exact phrasings (the preemptive batch may cover some).
4. The hunt refills slowly — 3,122 queued but only ~40-96 fresh fast-ATS
   rows per gate run after prefilters. If the pool drops below 20, run
   scripts/backfill-fast-ats.py --limit=100 to scan more boards.
5. RAM 0.5-2.3GB — structural (Cline desktop + gate + drain + UI). The
   memory guard clamps lanes automatically. Do not add more lanes.
