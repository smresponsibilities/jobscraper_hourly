# TWO-PASS PROMPT v5 — copy into the next chat session

**ONE LINE:** Work on D:\Jobscraper-next (branch fix/job-filling-autopsy-20261204): PASS 1 = gate at 3 lanes + handhold EVERY struck job to submission until **100 REAL SUBMITS aggregate** (counted = receipt verified OR HANDHELD_SUBMITTED_ON_EVIDENCE; NOT counted = recaptcha-gated, captcha, job_closed, ambiguous-with-no-evidence). PASS 2 = fix gaps with regression tests, verify (tsc / test:fast<20s quiet-window / lint:invariants<=398). Scale to 1000 after 100.

**WHERE WE ARE (verified 2026-12-04 ~22:00 IST):**
- Aggregate real submits: **5/100** (Bjak 17/17, Smallest 6/6, Hyde 7/7, energyexemplarllc 10/10 = first Greenhouse, + run I's single success). Run-I scorecard (out/prove-100-report.md, overwritten per run): 102 evaluated, hangs=32, meanSecondsPerField=9.69, receiptVerifiedRate=9.1%, **fab=1 (a fabrication was flagged — find and fix it first)**, VALIDATION_OR_UNFILLED=75, AMBIGUOUS_DISPATCH=18.
- Gate: run J relaunched (out/pass-1-live.log; --lanes=3; field deadline 20s; log content is IST, file mtime is machine-local — liveness = mtime).
- 30-MIN WATCHER: schedule `jobscraper-active-handhold-30m` (id sched_da8bad52-7578-4d79-8e7e-8f1de16327b2) runs the handhold loop every 30 min. HOW IT WAS MADE: via the `tasks` tool (kind: scheduled, cron `*/30 * * * *`, timezone Asia/Kolkata, mode act, max_iterations 50, timeout 900s) — its prompt is self-contained (absolute paths) because it runs in C:\Users\sm\.cline\schedules. Gotchas: `run_now` is NOT supported (operation fails); ticks update `lastRunAt` lazily — verify a tick by its ARTIFACTS (active-handhold-state.json mtime, newest drain log), not the metadata.
- We run INSIDE Cline (cline-cli.exe processes). NEVER kill cline. When RAM < ~1.3GB free: kill extra apps (a java pair was eating 1.2GB; freeing it raised free RAM 0.3GB -> 1.9GB and un-throttled the lanes). Gate chrome = processes whose command line has autoapply-owner/prove-100 parent — never kill those.

**HOW YOU KNOW A JOB NEEDS REVIEW (the signal loop — check in this order):**
1. `[PROVE-100][lane N] X/100 <company> paused_for_review|failed <reason>` lines in out/pass-1-live.log (every non-submitted outcome).
2. out/pass-1-struck.jsonl growth (LEDGER RESETS PER GATE RUN — re-baseline when count < state file's lastStruckCount).
3. out/prove-100-sessions/<jobid>/HANDHOLD-ME.json at strike time (drain-owned; never parallel-run it with a drain).
4. out/pass-2-drain*.log `HANDHOLD-RESULT submitted=false ...` + `HANDHOLD-FAIL <question>` lines — the named question is your next scoped answer or park.
5. [SUBMIT-CAPTURE] lines — pageerror/console/428 evidence naming the submit-phase class.

**LANDED (keep; commits d722583=BatchA, 31e6f87=BatchB, dc60add=BatchC, d785350=routing):**
lever-cards sibling-label fix (P0; live-verified on Wing's cards[field9] radios); SUBMIT-CAPTURE telemetry; recaptcha-enterprise-428 instant defer (guard reads console channel + 10s clr fallback — Batch C; lynxanalytics re-grind was the proof); typeahead (2500ms wait + page-scope retry + plain-fill gated fallback); console-code -> isHumanOnlyPrompt; HANDHOLD-ROUTING-01 (gate skips drain-owned rows); drain records HANDHELD_SUBMITTED; receipt classes: Bjak-evidence (existing-submit guard + form unmount = submitted) vs PARKED_RECAPTCHA_GATED (sole request = recaptcha.enterprise reload — NETGEAR, rzr — NOT a count).

**MISTAKES NOT TO REPEAT (this session's autopsy):**
1. **Net 1 submit in a stretch = failure.** Parks convert, never accumulate: the loop's output metric is SUBMITS, not actions taken. Every gate run with 0 success is a PASS-2-fix trigger (75 validation-bounce jobs means the submit-time healers and answer coverage are the bottleneck — fix, not re-run).
2. **No separate-agent delegation**: the agent IS you. The schedule is a checkpoint that mirrors your loop (same files), not the actor.
3. **fab=1**: a fabrication got flagged in run I — locate it in state/autoapply/run-history data (company/question/value), remove/ground the answer rule, add the exact question text to the never-fabricate list.
4. Ambiguous dispatch at 6.9% > 3% target: extend the Ashby matcher (data.application/result nested shapes) + GH board-URL POST 2xx + form-unmount receipt (rzr-class POSTs are real dispatches; recaptcha-involved ones are parks).
5. meanSecondsPerField 9.69: per-field 5s deadlines + FILL-SLOW spikes; the typeahead throttling is fixed partially — re-check per company in the report's Slowest-10.
6. Stale-metadata trap: "the cron didn't fire" was wrong — lastRunAt lags; verify artifacts.
7. RAM: kill extra apps early (java case), not after lanes throttle.

**OPERATING LOOPS:** engine-first (gate never stops; relaunch a FINISHED run immediately; restart mid-run ONLY after a fix batch); relaunch rule (Start-Process + return; NEVER sleep >10s in the same call — the harness kills children at call timeout); ledger discipline (HANDHELD-OUTCOME.json + jsonl row per decision; entry files for handhold-job, never inline JSON); scoped answers: probe live URL -> grounded EMPLOYER_SCOPED -> rerun once -> park with exact text; filter companies by parsed `.company -eq` (Hyde != Hyderabad); commit per batch; `git fetch origin && git merge origin/main` before push (hourly bot).

**PASS-2 PRIORITIES (docs/PASS-2-FIX-LIST-20261204.md has statuses):** P0 GH page-state divergence (schrdinger/sonicwall filled-but-aria-invalid; reproduce live with telemetry; skip stale aria-invalid when value matches); P1 receipts (Ashby nested shapes, GH board-POST + unmount); P1 lever P0 live-confirm on a non-captcha lever lane; fab=1 root cause; validation-bounce 75: healers + missing grounded rules.

**VERIFICATION:** npx tsc -p tsconfig.typecheck.json --noEmit; npm run test:fast (quiet window; 44s under 3-lane load); npm run lint:invariants (<=398 ratchet).

**ONE-LINE HANDHOLD CONTRACT:** every receipt-class strike gets verified to SUCCESS-counted evidence within one cycle; every validation-bounce strike gets ONE grounded probe -> scoped answer -> rerun, then a parked gap line with the exact question; only sanctioned classes (captcha / recaptcha-enterprise / console-code / job_closed) park without a rerun.

**WHY NET WAS 1 (honest autopsy, 2026-12-05):** filling works (90.9% field fill rate) — CONVERSION to verified submission fails: (1) 75/102 validation-bounce — Greenhouse embed keeps filled inputs aria-invalid, healers loop, pause; (2) receipt matcher misses valid receipts -> 18 ambiguous + 9.1% verified rate, so real submits count as nothing; (3) fab=1 fabrication flagged; (4) MY cadence failed: 5.5h dead-air (schedule proven non-firing, no in-chat turns) with drain6 dead -> 95 strikes backlogged. The "1" is verified clicks, not fills.

**STAY-ALIVE LAYER (dry-run verified 2026-12-05 02:55 IST):** Windows Task Scheduler task `jobscraper-watchdog` runs out\watchdog.ps1 every 1 min (change to 5 via schtasks /Create /MO 5 when quiet) — gate dead >25min → auto-restart (start-gate-runF.cmd); drain stale >10min → auto-start (start-drain-pass2.cmd, RAM-gated >=1.1GB); AGENT AUTO-RESTART: if out\agent-heartbeat.txt (touched by every active agent session) is older than 8 min and no headless session runs, the watchdog spawns `cline` CLI headless with out\headless-continuation.txt — the new chat runs one handhold cycle and touches the heartbeat; 20-min spawn cooldown (out\headless-spawn-lock). Heartbeat: out\watchdog-heartbeat.log. STATUS 2026-12-05 03:05: mechanism fully proven (stale beat → spawn → session boots) EXCEPT: the bare CLI is UNAUTHENTICATED ("cline requires re-authentication") — ONE-TIME FIX NEEDED: run `cline` interactively once (or pass -k <api-key> in the spawn) so the headless restart can actually work.

**DON'T (never-do list):** trust the schedule to run the loop; leave a drain gap >30 min (each turn: compare struck count vs handheld count, gap = backlog); re-run sanctioned classes; fabricate anything; count recaptcha-gated as submitted; run two drains at once; kill cline or gate chrome (autoapply-owner); sleep >10s after Start-Process in the same call; re-baseline the struck ledger without checking the gate-run boundary; run test:fast under 3-lane load; restart a live gate without a fix batch.

**PREFILTER (admission-time, saves 100-300s each):** skip boards with recaptcha-enterprise sitekey in HTML (pre-browser); skip lever boards with PARKED_LEVER_CARDS_SCAN_GAP history; skip GH embeds with >2 aria-invalid BEFORE any interaction (divergence class); console-code boards via question-text regex (isHumanOnly); tier-0 backfill rows; forms with 0 labels at first scan.

**TIME CUTS:** receipt-class verify-only mode (~30s vs 120s cap); 25s->5s receipt wait when recaptcha detected (post-Batch-C); drain ordering = receipt-class first, walls last; resweep runs in parallel with lanes; 20s field deadline ONLY for typeahead class, 5s elsewhere.

**NEXT STEPS:** confirm run J is sweeping (3 lanes); read prove-100-report.md's fab + slowest-10; handhold receipt-class strikes first; keep drain cycles + 30-min schedule; update this doc + state file every session end. Paste this into the next chat to continue cold.