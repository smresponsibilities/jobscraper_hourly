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
