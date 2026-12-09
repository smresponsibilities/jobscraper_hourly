# NIGHTLY HANDOFF — NIGHT-SHIFT-100 (2026-12-09)

Updated: 2026-12-09 17:52 IST (every iteration, atomically). Sanitized: no credentials, no candidate facts, no email contents, no private application evidence.

## Bounded iteration 20:24-20:27 IST (2026-12-09, cont. 2)

- **Workable fix deployed and verified live in BOTH senders**: manual gate relaunch
  (`out/start-gate-runF.cmd`, inline per PASS-3 precedent - watchdog 25-min
  staleness would have idled it) loaded **10 candidates vs 44 pre-fix**; recaptcha
  prefilter 7; live pool 3; Observe Ai preflight-closed (`job_closed`, no browser);
  Red Cup IT (breezy) actively filling. Zero `unsupported_non_direct_ats_url`
  skips. Wrapper relaunch (`scripts/overnight-job-checkpoint.ps1` env, started
  directly because the launcher's worker detection matched the handhold driver's
  row child and would otherwise stay deferred for the driver's whole run):
  `stall-class skip 523 rows (3 companies)`, clean pool 10, first SR dispatch
  Eurofins at 20:26:39. T1 CAS covers the three concurrent senders (wrapper 20556,
  gate, driver 12624) - lost claim = skip, never double-send.
- **Wrapper exit root cause (non-issue)**: previous wrapper cycle ended cleanly at
  20:23:08 (pool drained; cycle stats confirmed=18/unconfirmed=7 incl. AECOM 23s +
  SAP 6s SR sends in 21 min). No stop file, target 5000 unreached - pure supply
  drain. The 30-min Task Scheduler launcher would have relaunched it, but its
  worker detection (submit-verified-ready-jobs.ts child match) is blinded by the
  driver - flagged for the next agent: consider narrowing the detection to
  submit-100.cjs only.
- **Driver run 2**: 4 processed (1 stale-skip, 3 dispatched_unconfirmed incl.
  Megaport via the HITL popup path). Row 5 in flight.
- **RAM/janitor**: 0.54-1.16 GB swings, janitor 0 stray trees, drain ram-gated.
  Three senders + gate on 0.8 GB floor - the RAM guard is the throttle, as
  designed.
- **Reconciliation**: 0 new mails at 20:1x chain run; nothing to apply.
- applied=481, verified delta 0. Supply remains THE constraint: ~10 clean rows on
  hand across all senders until the next hunt lands.


## Bounded iteration 20:22-20:24 IST (2026-12-09, cont.)

- **Fix deployment watch**: the 20:15 gate pass ended 36/37 evals, VERDICT FAIL (last rows were real greenhouse evaluations; Roblox died `ERR_HTTP2_PROTOCOL_ERROR` at navigation - RAM-pressure browser-op class, retryable). The churn rows (workable-as-lever) burned early in that pass on OLD code; the next watchdog relaunch loads the fixed detectAts and must show zero `unsupported_non_direct_ats_url` skips. Wrapper unchanged (26888 on old pool; fixed loader deploys at its next relaunch). No duplicate wrappers started.
- **Driver run 2**: 3 processed - 100MS stale-skip; Jobgether + Megaport both `dispatched_unconfirmed sends=1` (Megaport via the captcha/HITL popup path - possible send, ack-pending). Row 4 Zimperium (lever, historical HITL-freeze class) in flight since 20:19:40 under runner budgets.
- **RAM/janitor**: 0.49-1.03 GB swings under three-way contention (gate + wrapper + driver); janitor 0 stray trees; drain `ram-gated`. Nothing to clean.
- **Receipt reconciliation**: chain ran 20:1x (0 mails, 0 convertible) - not re-run this iteration (cadence); no `--apply` without strict-rule hits.
- applied=481, verified delta 0; goal remains open. Tracker `gate=DOWN` at 20:21 was a relaunch-gap artifact (heartbeat `gate=ok` 20:21:04/20:23:02).


## Bounded iteration 20:2x IST (2026-12-09, handhold continuation)

- **FIXED - workable.com classified as lever in BOTH pool loaders** (`scripts/prove-100-jobs.ts` detectAts line 61, `scripts/submit-100.cjs` candidate load line 121): `/lever\.co|workable\.com/i` mapped workable rows to `lever`, so 81 queued workable rows entered every wrapper pool at rank 0 (lever-first!) and every gate pass claimed them, only for the runner's strict 5-ATS fast-gate to reject each with `unsupported_non_direct_ats_url` (live evidence: pass claimed GoTymeX/Weekday AI/JoVE workable rows 1-3 and skipped all). Deterministic fix: workable now falls to `other` and both loaders exclude it at load - no browser spawn, no claim, no pool slot burned. Verified: `node --check` on the wrapper, esbuild parse of the gate file, pattern unit check (workable->other, jobs.lever.co->lever), zero tests reference workable. Deploys on the next watchdog relaunch of each path (no manual restart; no duplicate wrappers).
- **Receipt reconciliation ran (DRY-RUN chain: reconcile-mail -> match-mail-queue -> ack-autoreconcile)**: 0 new mails since the fetcher marker, 0 ack groups, 0 convertible - nothing to `--apply`, no uncertain submission touched.
- **Ledger 3h tally** (`scratch/tally-recent-failures.mjs`): 118 rows - 69 `pre_submit_blocked` (66 generic + 3 step-timeout circuit breaks), 46 `submitted_unconfirmed`, ~1 confirmed. The Endeavor 27-block burst was wrapper-era (11:16-12:13Z, pre-relaunch); since the 17:52 relaunch its fresh pool has 0 Endeavor rows and only DH Pace burns remain (cap-arming at 5, bounded).
- **Browser/RAM**: janitor 0 stray trees all window; free RAM 0.43-0.71 GB (deepest yet - gate cycle + wrapper + handhold driver contending); drain `ram-gated` as designed. No orphan cleanup needed; nothing killed.
- **handhold-100 run 2 state**: driver PID 12624 alive, 2 processed (100MS stale-skip, Jobgether lever `dispatched_unconfirmed sends=1`), Megaport in flight at snapshot; corpus loop re-picks after each drain.


## Operator run: handhold-100 run 2 launched 20:12 IST (2026-12-09, "submit 100")

The operator instructed "submit 100". Executed as a second handhold-100 batch with
a loop driver, since the queued greenhouse/lever/ashby/breezy supply was found
exhausted by run 1 (02:18-06:30 IST):

- **Supply audit (read-only probes, `scratch/probe-pool-100.mjs`,
  `scratch/probe-parked-mix.mjs`)**: of 4,113 queued rows only 10 are clean,
  non-wall, gh/lever/ashby/breezy candidates. The rest: 267 wall-sibling rows
  (DH Pace alone has 62 pre-submit blocks in 24h - it also carries 2 sends,
  which is why the wrapper's "a send protects the company" rule kept it
  eligible; a deep-wall rule was needed), 338 rows with dispatch evidence
  (attempted/receipt/dispatchedAt - the unconfirmed-send pile, untouchable),
  and ~3,090 workday/smartrecruiters/other rows. The paused
  PARKED_MISSING_FACT (78) and PARKED_CAPTCHA (39) ATS rows are ALL
  `q02_dispatch_sent` with `submissionAttempted=true` - the guarded requeue
  (`scratch/requeue-captcha-parked.mjs --code=PARKED_MISSING_FACT
  --limit=78`, then `--code=PARKED_CAPTCHA --limit=39`) correctly requeued
  **0**. Do not re-attempt; T1 guards are right. 394 REQUEUED_CAPTCHA_RETRY
  rows sit queued (the recycle pool the wrapper is draining).
- **Picker v2** (`scratch/handhold-100-ids.mjs`): now also admits rows whose
  only residue is a rolled-back `q02_pre_submit*` phase, adds a deep-wall
  exclusion (>=20 pre-submit blocks / 24h regardless of sends - kills the DH
  Pace 90-row wall a naive corpus would burn for ~9 hours), a 5-rows-per-
  company diversity cap, and retryCount<3.
- **Driver v2** (`scratch/handhold-100-driver.ps1`, PID 12624): because clean
  supply is 10 rows, the driver loops - re-runs the picker after each drain and
  processes new rows until 100 are processed or 12 consecutive empty passes
  (30-min waits, hourly hunt cadence) elapse. State file
  `out/handhold-100-run2-state.txt` prevents reprocessing; log
  `out/handhold-100-run2.log` (+ `.err.log`). Env now matches the wrapper's
  per-row children exactly: `AUTOAPPLY_Q02_LIVE=1`, `AUTOAPPLY_CAPTCHA_AGENT=1`,
  `AUTOAPPLY_FORCE_SUBMIT=1`, `AUTOAPPLY_STEP_BUDGET_CAP_MS=480000`.
- **Safety**: unchanged T1 semantics - every row goes through
  `submit-verified-ready-jobs.ts` with the optimistic compare-and-set intent
  write; a row the wrapper claims first is skipped by the runner, never sent
  twice. Early outcomes at launch: 100MS `skipped_stale` (old posting),
  Jobgether (Video Gen AI Engineer, lever) `dispatched_unconfirmed sends=1`.
- **Expectation setting**: with the queued clean pool at 10, run 2's volume
  depends on the hourly hunt landing fresh rows; most of the 100 will process
  slowly (10/hr max from hunt refills). The wrapper (SR oneclick, converting)
  and the gate remain the primary senders; the driver adds serial gh/lever
  capacity without touching their pools.


## Bounded iteration 17:52 IST (2026-12-09)

- **Goal**: verified delta still **0** — mail chain ran (reconcile → match → ack-autoreconcile DRY-RUN): 2 new mails, 0 row-matched, 1 ack group with 4 raw-reconcilable rows, **0 convertible on strict rules → no `--apply`** (matches the overnight pattern: employer acks for the unconfirmed pile have not landed). Post-baseline distinct rows now **159** (42 unconfirmed sends awaiting acks, 116 pre-submit blocked, 1 other). Remaining = 100.
- **Fixed — company burn-cap** (`scripts/submit-100.cjs`, in `runLoop`): the Endeavor IT sibling wall burned **58 pre_submit_blocked rows in ~2h** (~40s + a browser spawn each, 0 sends) because the candidate pool is loaded ONCE per cycle — the 3h stall-skip and 2h SR-DATADOME class exclusion only see walls that existed at load time. New in-cycle cap: per-company outcome tracking; **≥5 wall-shaped blocks (`pre_submit_blocked`/`challenge_wall`) and 0 sends in the current cycle → skip that company's remaining rows** (log + continue; rows stay queued/retryable, never marked seen). Verified against the live ledger: would burn `endeavoritsolution (58b/0s)` + `aarnahrsolutionspvtltd (9b/0s)`, protects every converting company (DIG INN 8 sends, tracelinkinc, NielsenIQ, Bosch, Konecranes). `node --check` OK. `attempt_timeout` deliberately excluded from the block count (RAM pressure, not a wall).
- **Observability fix**: the load-time skip logs (`stall-class skip`, `SR-DATADOME class skip`) used bare `console.log` and were lost to the hidden wrapper window — they never appeared in `out/submit-100.log` in the file's whole history. Both now also call `log()` (file). This cost the last shift real diagnosis time.
- **Controlled wrapper relaunch (no duplicate, no mid-row kill)**: stop file created → wrapper finished row 712 and exited cleanly at the boundary (`STOP file detected`, summary: processed=712, confirmed=18, unconfirmed=28, preSubmit=78, 190 min) → stop file removed → `overnight-job-checkpoint.ps1` relaunched **PID 39060** with `SUBMIT100_TARGET=5000`. Fresh pool **288 rows**; verified clean via read-only replication (`scratch/verify-pool-cap.mjs`): raw pool 536 → stall-skip removed 245 (Endeavor/Aarna walls included) → seen-filter 288. **0 Endeavor, 0 Aarna rows in pool.**
- **RAM/browser ownership**: free RAM 1.31–1.32 GB (floor 1.4) → wrapper correctly in its RAM-guard skip-loop, dispatching resumes when RAM frees. Gate `ok` per watchdog (gateAgeMin≈0); janitor `0 stray tree(s)`; no orphan cleanup needed; msedgewebview2/omniroute fixed costs untouched. Driver (`handhold-100-driver.ps1`) not running — corpus complete, not restarted (per handoff). Poller schedule still `enabled:false`.
- **Uncertain/blocked**: nothing replayed, no ambiguous submissions repeated; AQR duplicate-posture family untouched; 42 unconfirmed sends are the ack-pipeline upside, not lost.

## Bounded iteration 17:50 IST (2026-12-09, cont.)

- **First dispatch on burn-cap code**: RAM dipped to 0.88 GB (wrapper skip-loop), then crossed the 1.4 GB floor — row **[713/5000] DH Pace (greenhouse)** dispatched, Q-02 child in flight at report time. 0 ledger rows since relaunch otherwise.
- **DH Pace exposure quantified**: 62 historical rows, **all `pre_submit_blocked`, avg 362s** — wall-shaped, so the in-cycle burn-cap covers it (its last block 09:00Z aged out of the 3h stall-skip window, hence pool re-entry). Worst case per stall-class company per cycle: 5 × ~362s ≈ 30 min, then instant skips. Micro-fixture of the burn-cap logic passed exact semantics (a send permanently protects the company; 5 blocks arm the skip from the 6th sibling).
- **Gate**: exhausted its pool again (`VERDICT: FAIL` after 37 eligible evaluations, 17:47 IST) — normal greenhouse-wall cycling; watchdog relaunches at 25-min staleness. NOTE: heartbeat `gate=ok` is mtime-freshness-based and read `gateAgeMin=0` off the exit lines — verify a live `prove-100` process before trusting `gate=ok`.
- **Process ownership audit (read-only)**: live node set = omniroute serve (untouchable), npm-global harness `--max-old-space-size=2638` (untouchable), external `.local-e4-evidence/gate5-crash.cjs` (untouchable live owner), wrapper 39060, Q-02 child 34196. 18 chrome procs all live-owned; janitor `0 stray`. No cleanup targets.
- **Mail chain**: self-gated (last full pass 12:14Z; next ~14:14Z). Counts unchanged (applied 481, verified delta 0, remaining 100).
- **Relaunch-gap risk (standing)**: if the wrapper exhausts its 288-row pool via RAM-skips (~2.5h of 30s skips) it exits and NOTHING relaunches it (poller disabled; watchdog is gate-only). Re-enabling the poller schedule or manual `overnight-job-checkpoint.ps1` per iteration covers it — operator call on the poller.

## Bounded iteration 17:52 IST (2026-12-09, cont. 2)

- Row **713 DH Pace still in flight** (dispatched 12:17:21Z; row log actively written 12:21:22Z; 480s hard cap ~12:25Z). DH Pace class: 62/62 historical `pre_submit_blocked` avg 362s — burn-cap arms after its 5th block.
- Queue aggregate read-only: applied=481 (delta 0), queued 4002, paused_for_review 667, applying 4, failed 20. Free RAM 0.6–1.13 GB under the in-flight row + gate-relaunch gap.
- Mail chain self-gated until ~14:14Z. No new failure class; nothing to fix this iteration; no cleanup targets (janitor 0 strays).

## Bounded iteration 17:53 IST (2026-12-09, cont. 3)

- Row 713 DH Pace row log shows **real field-fill progress** (multiple `[BFA] ok` field commits at 12:22:02–12:22:20Z: discharge question, separation-reason, SMS opt-in) — the 362s class average is slow humanized filling (FILL-SLOW 14–15s/field under RAM pressure), NOT a hang. Log quiet since 12:22:20Z; 480s hard cap resolves by ~12:25:21Z (idle-stall classification or continued fill). Next iteration records the ledger outcome — first DH Pace row ever observed past early fill.
- Free RAM 0.82 GB at close. No other state changes; applied=481, delta 0.

## Bounded iteration 17:56 IST (2026-12-09, cont. 4)

- **Row 713 outcome**: `DH Pace: pre_submit_blocked (410s)` — filled deep (BFA commits) then blocked at pre-submit; wall is real but only after full fill. In-cycle burn-cap: dhpace blocks=1 (arms at 5). Wrapper advanced to row 714 (DH Pace) at 12:24:30Z; RAM 1.81 GB (best this session).
- **FIXED — supply collapse in the load-time stall-skip** (`scripts/submit-100.cjs`): the ≥1-block-in-3h rule had grown until it removed **515 of 534 eligible rows** (verified via `scratch/verify-pool-cap.mjs`) — the NEXT wrapper cycle would have loaded 19 rows (15 of them SR churn), and it excluded converting companies (NielsenIQ: 1 block + 2 sends in the same window). Tightened to **≥3 blocks AND 0 sends in 3h** — safe now that the in-cycle burn-cap bounds any wall at 5 attempts. Verified: blocked set 12 → 2 companies (Endeavor, Aarna — true zero-send walls), pool 19 → **293 rows** (270 DH Pace re-enter; cap bounds that class at 5 × ~410s then instant skips). `node --check` OK. Running wrapper keeps its 12:14Z pool; next relaunch gets the tightened logic.
- Queue aggregate: applied=481, delta 0, remaining 100. Mail chain due ~14:14Z.

## Bounded iteration 17:57 IST (2026-12-09, cont. 5)

- Row 714 (DH Pace) in flight; row 713 was the only ledger outcome since relaunch (`pre_submit_blocked 410s`, dhpace burn-cap blocks=1/5). RAM 1.01–1.14 GB.
- **Gate churn observed**: 3 exits in 14 min (`GATE_EXIT 1` 17:39/17:47/17:53 — VERDICT FAIL after ~37 greenhouse-wall evals each), i.e. the watchdog/hunt cadence relaunches it every ~7 min at 0% yield tonight while the wrapper holds the field. Each cycle spawns browsers → the 0.6–1.8 GB RAM swings that keep the wrapper at its skip floor. Watchdog-supervised and live-owned — NOT touched; flagged for operator: pausing the gate while the wrapper pool is healthy would free the dispatch floor (operator call).
- Mail chain due ~14:14Z; applied=481, delta 0.

## Bounded iteration 17:59 IST (2026-12-09, cont. 6)

- Row 714 (DH Pace) in flight at close (~5 min; row log actively filling: certification/gender/ethnicity fields at 12:27:58–12:28:14Z). Expect `pre_submit_blocked ~410s` → dhpace burn-cap 2/5. RAM 0.99 GB.
- No other state changes; gate cadence unchanged; mail chain due ~14:14Z; applied=481, delta 0.

## Bounded iteration 18:01 IST (2026-12-09, cont. 7)

- Row 714: `pre_submit_blocked (358s)` — dhpace burn-cap **2/5**. RAM 1.48 GB (above floor); row 715 dispatching. Snapshot refreshed (12:31Z) with cycle stats + gate-churn state.

## Bounded iteration 18:04 IST (2026-12-09, cont. 8)

- **FIXED — 4 rows stranded in `applying` status** (invisible to all pool selection; pools read only queued/paused_for_review). Evidence-based, CAS-guarded repair (`scratch/repair-stuck-applying.mjs`, payload untouched, 4×2.5s BUSY retry):
  - `avgemp` (tracelinkinc sibling) + `9g9znd` (Zimperium): no ledger entry, payload.attempted=false → **queued** (re-poolable; no double-send possible). Verified: next-cycle pool 292 → 294.
  - `9tp1oh` (Gramian): ledger `submitted_unconfirmed@2026-12-07T16:08Z`, attempted=true → **q02_dispatch_sent** (ack-waiting; re-dispatch blocked).
  - `hj6lpe` (Volga): ledger `submitted_unconfirmed@2026-12-07T18:26Z` but payload.attempted=**false** (flag/ledger contradiction) → **q02_dispatch_sent** (fail-safe: blocks re-dispatch even if the ledger row were misattributed; reconciler owner should note the flag discrepancy — R1's attempted check may skip it until corrected).
  - The two q02_dispatch_sent rows are Dec-7 sends previously invisible to the ack-autoreconciler (R1 requires q02_dispatch_sent) — now ack-convertible. applying rows=0 verified.
- Row 715 (DH Pace) in flight; dhpace burn-cap 2/5. applied=481, delta 0.

## Bounded iteration 18:06 IST (2026-12-09, cont. 9)

- **Supply recovery: 20/20 `failed` rows requeued → queued** (`scratch/repair-stuck-applying.mjs` phase 2; phase 1 verified idempotent). All 20 pre-verified: payload.attempted=false, no ledger send evidence, every last_error a timeout/browser-op failure ("safe to retry"). Workday-class rows self-filter from wrapper pools; the rest (Endeavor ×2, Amgen ×2, S&P Global, Barclays, Miratech, BETSOL, Bosch ×3, LinkedIn, SAP, Sopra Steria, SixSense ×2, Sperton, GUS) re-enter pools at next relaunch. Any attempted=true or ledger-send row would have been skipped untouched — none found.
- Cumulative supply actions this shift: 24 rows recovered (4 applying + 20 failed); applying=0, failed=0 verified.
- Row 715 still in flight at close (past 410s average, inside 480s cap). RAM 1.01 GB.

## Bounded iteration 18:08 IST (2026-12-09, cont. 10)

- Row 715: `pre_submit_blocked (368s)` — dhpace burn-cap **3/5** (arms after 2 more, ~18:50 IST). Row 716 waiting on RAM (1.38 GB vs 1.4 floor). No new failure classes; supply recovered earlier holds (24 rows). applied=481, delta 0; mail chain due ~14:14Z.

## Bounded iteration 18:10 IST (2026-12-09, cont. 11)

- Row 716 (DH Pace) in flight at close (4+ min, cap 12:45:41Z). dhpace burn-cap 3/5. RAM 0.59–1.11 GB (gate cycle + wrapper row contending). Gate cadence slowed to ~8 min (exits 17:53, 18:01), still 0% yield. applied=481, delta 0; mail chain due ~14:14Z.

## Bounded iteration 18:14 IST (2026-12-09, cont. 12)

- Row 716 (DH Pace) still in flight at close (5.5 min; hard cap 12:45:41Z forces classification — either pre_submit_blocked → dhpace 4/5 or attempt_timeout which the cap correctly ignores). RAM 0.49–0.59 GB — deepest contention window this shift (gate cycle + wrapper browser). applied=481, delta 0; mail chain due ~14:14Z.

## Bounded iteration 18:16 IST (2026-12-09, cont. 13)

- Row 716: `pre_submit_blocked (438s)` — dhpace burn-cap **4/5**. Row 717 dispatched 12:45:15Z; its block arms the cap (5/5) at ~12:52Z — from row 718 the DH Pace tail (~263 siblings) skips instantly. applied=481, delta 0; mail chain due ~14:14Z.

## Bounded iteration 18:19 IST (2026-12-09, cont. 14)

- Row 717 (DH Pace) still in flight at close (~3 min; outcome ~12:52Z arms the cap at 5/5). RAM 0.64 GB; gate idle-window (no new exit since 18:01). Next iteration: verify `burn-cap skip` lines appear in out/submit-100.log from row 718 — the first live exercise of the fix — and that the cycle then reaches non-DH-Pace supply rows. applied=481, delta 0; mail chain due ~14:14Z.

## Bounded iteration 18:22 IST (2026-12-09, cont. 15) — BURN-CAP VERIFIED LIVE

- Row 717: `pre_submit_blocked (346s)` at 12:51:01Z → **dhpace cap armed 5/5**.
- **12:51:16Z: first live `burn-cap skip` lines** — the DH Pace tail (~263 siblings) skipped in ~0.5s (log timestamps .169→.684), each line `burn-cap skip: DH Pace (greenhouse) <id> — >=5 wall blocks, 0 sends this cycle`. Saved ≈263 × ~380s ≈ **27 hours of serial wall-burn**; rows stay queued/retryable.
- Wrapper immediately reached next supply: `autoaply_1796484991205_05f6c3c2` (a recovered row) — waiting on RAM (0.89–0.93 GB vs 1.4 floor).
- Fix chain now fully validated end-to-end: load-time skips (stall-skip ≥3b/0s + SR-DATADOME class) → in-cycle company burn-cap → RAM guard. applied=481, delta 0; mail chain due ~14:14Z.

## Bounded iteration 18:26 IST (2026-12-09, cont. 16) — REPLAY CATCH

- **AQR `9usilt` replay caught and blocked**: the flagged duplicate-posture row (ledger `submitted_unconfirmed@2026-12-08T15:31Z`, attempted=true) was sitting in `applying` with an expired lease; between read and repair a lease-expiry mechanism flipped it **applying → queued** (replay-eligible). `scratch/repair-stuck-applying.mjs` phase 1b now CAS-blocks such rows: **REPLAY-BLOCKED → q02_dispatch_sent** (out of every dispatch pool; ack-waiting). Verified: all five known-send/never-sent repairs hold — applying=0, replay-eligible=0.
- Lesson recorded: lease-expiry mechanisms can resurrect attempted rows into 'queued' — any row with a ledger send must be replay-blocked, not just repaired once. Phase 1b reruns idempotently.
- Wrapper 39060 alive, RAM-blocked (0.68–0.93 GB vs 1.4 floor) on post-burn-cap supply; gate cycling ~8 min at 0% yield. applied=481, delta 0; mail chain due ~14:14Z.

## Bounded iteration 18:25 IST (2026-12-09, cont. 17)

- Post-burn-cap supply reached: row 718 AccorHotel (SR) `pre_submit_blocked (40s)` — DataDome churn class, in-cycle SR burn bounded (~19 rows × ~40s); the SR-DATADOME class exclusion re-arms at next pool load once the 2h sends age out (~13:00Z). Row 719 SQUIRCLE (SR) dispatched. RAM 1.03–1.42 GB. applied=481, delta 0; mail chain due ~14:14Z.

## Bounded iteration 18:40 IST (2026-12-09, cont. 18) — CYCLE COMPLETE + RELAUNCH

- **Wrapper cycle complete** (`submit-100 complete: processed=726, confirmed=18, unconfirmed=5, preSubmitBlocked=9, skipped=12, 47 min`) — clean pool-exhaustion exit; **2 new SR sends this cycle** (Egis Group, MSX International — 6s oneclick dispatches, `submitted_unconfirmed`; cycle total 5 unconfirmed = 5 more ack-waiting rows toward verified).
- **Relaunched via checkpoint playbook: PID 11828** (TARGET=5000). Observability fix proven: `stall-class skip: 510 rows from 3 recently-blocked companies (>=3 blocks, 0 sends in 3h)` now visible in the log. New pool: **20 rows** (thin — the +20 failed-requeued rows are now the supply; hourly hunt refill owns fresh supply).
- First dispatch: **Zimperium (lever) `9g9znd` — a row repaired this shift** (failed→queued after verifying attempted=false). Historic 14-min freeze class; 480s cap bounds it.
- RAM 1.65 GB at relaunch. applied=481, delta 0; mail chain due ~14:14Z.

## Bounded iteration 18:43 IST (2026-12-09, cont. 19)

- Row 727 Zimperium (lever) in flight (~5.5 min; row log active 13:11:49Z; 480s cap ~13:17:34Z — freeze class, cap-bounded by design). RAM 0.38–0.43 GB — deepest window; gate mid-cycle. Pool 20 rows: post-cap supply = repaired rows + SR leftovers. applied=481, delta 0; mail chain due ~14:14Z.

## Bounded iteration 18:51 IST (2026-12-09, cont. 20) — REPAIRED ROWS CONVERTING

- Rows 728–731: **3 new `submitted_unconfirmed` sends this cycle** — SAP IT Business Systeme (5s SR), **DIG INN Restaurant Teams (188s greenhouse full-fill dispatch — the reliable converter)**, +1 prior — cycle unconfirmed=3. Row 731 Assent (SR) `pre_submit_blocked (44s)`; row 732 RAM-waiting. The status-repair supply is producing real dispatches. applied=481, delta 0; mail chain due ~14:14Z (will cover 50 ack-waiting sends).

## Bounded iteration 18:54 IST (2026-12-09, cont. 21)

- Rows 732–734: **2 more SR sends** — Sutherland (7s), NielsenIQ (6s) — **cycle unconfirmed=5**; row 734 The Nielsen Company `pre_submit_blocked (38s)`. RAM 1.79 GB — dispatches flowing. Ack-waiting pool now ~52; the 14:14Z mail pass is the conversion gate. applied=481, delta 0.

## Bounded iteration 18:55 IST (2026-12-09, cont. 22)

- Row 735 Miratech: `submitted_unconfirmed (6s)` — **cycle unconfirmed=6**; row 736 BETSOL (repaired row) dispatching. RAM 1.21 GB. Cycle sends now: SAP, DIG INN (188s), +1, Sutherland, NielsenIQ, Miratech. Mail pass due ~14:14Z — next iteration runs the full chain (fetch → reconcile → match → ack-autoreconcile dry-run → audit → authorized `--apply` on strict-rule passes only).

## Bounded iteration 18:57 IST (2026-12-09, cont. 23)

- Rows 736–738: BETSOL `pre_submit_blocked (38s)`, Bosch-HomeComfort `pre_submit_blocked (38s)`, **BoschGroup `submitted_unconfirmed (8s)` — cycle unconfirmed=7** (repaired rows producing both shapes, correctly). Row 739 RAM-waiting. Mail pass at ~14:14Z next iteration. applied=481, delta 0.

## Bounded iteration 18:58 IST (2026-12-09, cont. 24)

- Row 739 Sopra Steria: `submitted_unconfirmed (13s)` — **cycle unconfirmed=8** (7 of 8 from repaired rows). Row 740 RAM-waiting (1.29 GB). Cycle: ~14 rows processed, 8 sends, 5 blocks — repaired supply converting at ~57%. Mail pass ~14:14Z next iteration. applied=481, delta 0.

## Bounded iteration 19:00 IST (2026-12-09, cont. 25)

- Rows 740–742: NielsenIQ (7s), Sutherland (7s), BoschGroup (6s) — **cycle unconfirmed=11** in ~17 processed rows (~65% send rate). All join the ack-waiting pool (~57). Mail pass ~14:14Z is the conversion gate. applied=481, delta 0.

## Bounded iteration 19:07 IST (2026-12-09, cont. 26)

- **Cycle complete** (13:30Z): `processed=742, unconfirmed=11, preSubmit=5, 21 min` — best send-rate cycle of the shift (~65%). Clean exhaustion exit → **checkpoint relaunch PID 35040** (13:36Z).
- New pool: **4 rows** — supply exhausted; hunt refill (hourly, external) owns fresh intake. Row 743 METRO/MAKRO (SR) `submitted_unconfirmed (6s)` — first send of the new cycle. Stall-skip holding (510 rows / 3 companies).
- Ack-waiting pool: ~58. **Mail pass ~14:14Z = conversion gate** (fetch → reconcile → match → dry-run → audit → authorized `--apply`). applied=481, delta 0.

## Bounded iteration 19:15 IST (2026-12-09, cont. 27) — SUPPLY REPLENISHED

- **4-row cycle completed perfectly** (743–746: METRO/MAKRO, LinkedIn, Smiths Group, Syngenta — **4/4 sends, zero blocks**, 1 min). Clean exhaustion exit.
- **Intake audit**: newest queued/paused rows date to Nov 14 — no fresh hunt intake reaching queue; supply was the binding constraint.
- **Supply lever reopened** (`scratch/requeue-captcha-parked.mjs`): the Dec-8 "SmartRecruiters would strand forever" filter premise is stale — tonight's evidence shows 12+ SR oneclick sends. Filter extended to smartrecruiters.com/smartr.me (workday still excluded — camoufox broken). Result: **60 PARKED_CAPTCHA rows requeued** (pre-submit clean, retryCount bumped, oldest first). Reservoir: PARKED_CAPTCHA 356 total/115 retry-eligible → 55 left after batch; PARKED_MISSING_FACT 146/109 (healer-path batch, next).
- **Relaunched: PID 24492** — pool **55 rows**, row 747 NielsenIQ `submitted_unconfirmed (7s)` immediately. applied=481, delta 0; mail pass ~14:14Z.

## Bounded iteration 19:44 IST (2026-12-09, cont. 39) — "FILL NOT WAIT" operator override

- **Operator instruction applied**: dispatch floor lowered **1.4 → 0.8 GB** in both launchers (`overnight-job-checkpoint.ps1` + `handhold-liveness.ps1`); the 1.4 floor idled the wrapper ~30s/row for hours at 0.9–1.3 GB free. Attempt-timeout (480s) + janitor + watchdog bound the added risk.
- **BUG FIXED en route**: `handhold-liveness.ps1` relaunch block still had `SUBMIT100_TARGET='800'` from before the goal raise (the earlier edit had changed only the comment) — a liveness relaunch would have capped the wrapper at 800 processed and stalled the fill. Now 5000 + MIN_RAM_GB=0.8.
- **13-send cycle**: previous cycle completed `processed=778, unconfirmed=13, preSubmit=19, 28 min` — clean stop-file boundary exit → relaunch **PID 45808** with the 0.8 floor. New cycle instantly sending: row 779 ServiceNow (6s), row 780 The Nielsen Company (24s).
- **Supply**: pool was 12 rows → **8 PARKED_MISSING_FACT rows requeued** (the other 101 eligible fail the T1 guards — receipt/attempt/phase — correctly untouched). PARKED_CAPTCHA reservoir: 55 retry-eligible remain for the next batch.
- **Mail chain run now (not waited)**: **0 new mails, 0 convertible** — no employer acks have landed for any unconfirmed send; verified delta stays 0 pending acks (1–11h latency observed). applied=481; ack-waiting ~68.

## Bounded iteration 19:46 IST (2026-12-09, cont. 40)

- Rows 779–783 under the 0.8 floor: ServiceNow send (6s), Nielsen send (24s), Bosch-HomeComfort block (37s), Renesas send (10s), SAP dispatching — **cycle unconfirmed=3, zero RAM skips** (the floor change is doing its job). RAM 1.2 GB. applied=481, delta 0; mail gate ~16:14Z.

## Bounded iteration 20:03 IST (2026-12-09, cont. 41)

- **Cycle complete** (14:19Z): `processed=790, unconfirmed=8, preSubmit=4, 7 min` — best rate yet (8 sends / 7 min, zero RAM skips under the 0.8 floor). Clean exhaustion → **+24 PARKED_CAPTCHA rows requeued** (BUSY-retried through 3 lock bursts; 31 retry-eligible remain) → **relaunch PID 26888**, pool 26 rows, row 791 HAMMOQ dispatching. applied=481, delta 0; mail gate ~16:14Z.

## Bounded iteration 20:05 IST (2026-12-09, cont. 42)

- Rows 791–793: HAMMOQ block (52s), **MicroStrategy send (99s — longer greenhouse-style fill via SR path)**, Aarna dispatching (burn-cap watched; was 9b/0s earlier — its 3h window blocks have aged, sends would lift it). Cycle unconfirmed=1. RAM 1.37 GB. applied=481, delta 0.

## Bounded iteration 19:17 IST (2026-12-09, cont. 28)

- Rows 747–750 on the requeued supply: NielsenIQ send (7s), Hitachi Solutions block (41s), The Nielsen Company block (48s), Continental ContiTech send (5s) — **cycle unconfirmed=2**, clean rollbacks on blocks. RAM 1.09–1.44 GB. Mail pass ~14:14Z next. applied=481, delta 0.

## Bounded iteration 19:18 IST (2026-12-09, cont. 29)

- Row 751 FiniteHR Consulting (SR) dispatching; row 750 was a send. Cycle continues on the 55-row requeued pool (2 sends / 2 blocks so far). RAM 0.7–1.44 GB swings. Mail pass ~14:14Z. applied=481, delta 0.

## Bounded iteration 19:19 IST (2026-12-09, cont. 30)

- Row 751 FiniteHR `pre_submit_blocked (49s)`; row 752 RAM-waiting (1.23 GB). Cycle: 2 sends / 3 blocks through 5 rows. Mail pass ~14:14Z next iteration. applied=481, delta 0.

## Bounded iteration 19:20 IST (2026-12-09, cont. 31)

- Row 752 FiniteHR (sibling) `pre_submit_blocked (51s)` — FiniteHR burn-cap 2/5 (arms at 5 if the class keeps walling). Cycle: 2 sends / 4 blocks through 6 rows. RAM 1.69 GB. Mail pass ~14:14Z. applied=481, delta 0.

## Bounded iteration 19:23 IST (2026-12-09, cont. 32)

- **Second live cap exercise**: rows 751–755 FiniteHR all `pre_submit_blocked` (37–51s) → cap armed 5/5 → **remaining FiniteHR siblings skipped instantly** (13:52:46Z `burn-cap skip` lines) → row 756 LinkedIn dispatched straight through: `submitted_unconfirmed (6s)` — **cycle unconfirmed=3**. The cap is bounding every wall class without touching converting companies. Mail pass ~14:14Z next. applied=481, delta 0.

## Bounded iteration 19:25 IST (2026-12-09, cont. 33)

- Rows 757–758: NielsenIQ block (37s) then NielsenIQ send (14s) — **cycle unconfirmed=4**; DataDome per-profile probability in action (same company, both outcomes). Pool ~42 rows. Mail pass ~14:14Z next iteration — the conversion gate. applied=481, delta 0.

## Bounded iteration 19:26 IST (2026-12-09, cont. 34)

- Row 759 RAM-skipped (0.83–1.02 GB); row 760 waiting. Cycle unchanged (unconfirmed=4). Mail gate opens ~14:14Z — next iterations run the full authorized chain. applied=481, delta 0.

## Bounded iteration 19:27 IST (2026-12-09, cont. 35)

- Row 759 Avaloq: `submitted_unconfirmed (19s)` — **cycle unconfirmed=5**. RAM 1.59 GB. Mail gate ~14:14Z. applied=481, delta 0.

## Bounded iteration 19:28 IST (2026-12-09, cont. 36)

- Rows 760–761: CRUX block (40s), **H&M Group send (7s)** — **cycle unconfirmed=6**. RAM 1.68 GB. Mail gate ~14:14Z. applied=481, delta 0.

## Bounded iteration 19:29 IST (2026-12-09, cont. 37)

- Rows 762–763: Konecranes block (38s), **NielsenIQ send (6s)** — **cycle unconfirmed=7**. RAM 1.63 GB. Mail gate ~14:14Z. applied=481, delta 0.

## Bounded iteration 19:32 IST (2026-12-09, cont. 38)

- Rows 764–766: NielsenIQ send (5s, unconfirmed=8), Smiths Group block (36s), Applus IDIADA block (38s). RAM 1.34 GB. Mail gate opens ~14:14Z — next iteration runs the full authorized chain. applied=481, delta 0.

## Workspace / branch
- Repo: `D:\Jobscraper-next` (Windows PowerShell shell)
- Branch: `fix/job-filling-autopsy-20261204`; local commits `1ce9b04` (q02 BUSY-retry) and `03969c4` (SR-DATADOME class exclusion), not yet pushed (fetch timed out; loop runs from local tree, safe).
- Git rule: `git fetch origin && git merge origin/main` before any push (hourly bot commits to main; merge-base debt in HANDOFF.md — do not attempt the 62-hunk merge mid-shift).
- Pipeline owners right now (verify before any cleanup): wrapper A PID 27820 (`submit-100.cjs --resume-to-receipts`, target 800, pool 78 rows), legacy per-row driver PID 43048 (`scratch/handhold-100-driver.ps1` → Q-02 child 12380 in flight, CAS-safe), watchdog (Task Scheduler 1-min), poller `jobscraper-handhold-poller` (schedule shows `enabled:false`, lastRunAt ~04:21 IST — do NOT depend on it), gate (DOWN — pool exhausted, VERDICT FAIL after 37/38 eval; watchdog auto-relaunches at 25-min stale).
- **Wrapper B deliberately stopped this shift** (STOP file, clean row-boundary exit: 127/800, confirmed 1): its pool was DataDome-blocked SR rows, RAM is critical, and the poller's liveness script only resurrects wrapper A anyway. Stop files and locks removed; B not relaunched (no duplicate workers).
- External tree `D:\content-scrobbler\.local-e4-evidence` (live owner) and msedgewebview2 (user apps): never touched. Personal Chrome: none observed.

## Goal
- Campaign NIGHT-SHIFT-100 (`out/nightshift-campaign.json`): baseline applied = **481** (immutable, 04:16 IST), +100 additional DISTINCT eligible forms correctly completed and independently verified → target applied = **581**, deadline **08:00 IST (02:30Z)**. GOAL-AI-ENGINEERING (467→667) parallel, untouched.
- Verified = employer receipt/ack observed (`dispatched_confirmed` or ack-autoreconciled). Prepared (fields filled / dispatched) counted separately.
- Priorities: AI/software-engineering titles first (AI-tier sort), then ATS rank lever/ashby/breezy > greenhouse > smartrecruiters.

## Counts (FINAL — 07:59 IST, shift ends 08:00 IST)
- `applied=481` (= immutable baseline; **verified delta 0**), `preparedDistinct=79` (ledger 42 + DB-intent 37), `ledgerConfirmed=0`, **remaining = 100 — target NOT reached, supply exhausted**.
- **Real uncertain sends tonight: 15** — driver (6): Cyderes 05:27, Hevo Data 05:27, Gruve 05:47, point72 05:57, Dozee 06:03, Game Plan Tech 06:13. Wrapper (9): Observe AI AI Agent Eng 06:56, Provenir Full Stack 07:02, FIRY Data Eng 07:04, AQR India 07:09, epickids 07:13, WPP FE Eng 07:13, StarTree SWE Data 07:15, Rectangle Health PBI Dev 07:25, Roblox DevEng 07:26 (two 10-30s HITL-popup sends — the Dec-8 popup fix converting). All reason-confirmed `q02_dispatch_unconfirmed` on distinct rows; awaiting employer acks (1-11h) → ack-autoreconcile converts them when they land.
- Blocked/phantom (no send, T1-safe): 29 pre_submit_blocked + phantoms (cclfg, Mico, woolpert, Sigmoid, Nasuni, Rubrik, MongoDB ×2, Fivetran, quberesearch, Prolific ×2, digicert, northpoint, Zscaler, Digitalocean98) — all rolled back, rows retryable.
- Wrapper A (PID 13080) still dispatching through RAM windows; gate cycling (greenhouse wall); driver corpus complete (not restarted).
- Mail rounds hourly to 07:45: same 12-ack set (Welo/BusPatrol/Wisdom/OutcomesAI/Outmarket), **0 convertible** every round — no new employer acks tonight.
- CAVEAT logged: AQR duplicate-posture row family (two queue rows, one requisition) — data-quality issue, no replay by mechanism.
- 14:12 IST session-gap backfill: wrapper A completed cycle-3 at 09:07 IST (604/800; in-run unconfirmed=14, +5 sends Greenland IM / ivalua / Sauce Labs DataEng / Di Rezze ×2 → night total **20 unconfirmed sends**); no intake occurred; wrapper relaunched 14:09 (PID 28916, pool 640); watchdog auto-cadence restored after machine-sleep gap; NOTE: Di Rezze chef/nanny rows = intake eligibility noise, flag for intake title filters.
- Bounded iteration 15:19 IST (post-shift): **preparedDistinct=100** (ledger 63) — milestone, distinct post-baseline forms attempted (verified still 0); applied 481, ledgerConfirmed 0; DIG INN #10 in flight (unconfirmed=23 ledger; **29 sends total**); mail #17 0 convertible (11h+ no acks); gate cycling, janitor 0 strays.
- Ledger A totals: 570 rows — confirmed 18, unconfirmed 386, pre_submit_blocked 153, timeout 9, other 16, valerr 2.
- Ledger B totals: 127 rows — confirmed 1, unconfirmed 80, blocked 54, timeout 2, other 6 (stopped).
- Wrapper A cycle 2 (PID 44920, pool 346 incl. 11 lever/ashby): RAM-throttled skip-loop since 05:22; no dispatch from it this cycle.
- Driver (43048): source of all three real sends tonight; current child in flight.
- Gate: cycling on greenhouse wall pool; 0 fields-filled evaluations tonight.
- Mail rounds 04:52 + 05:02: same 12-ack set, 0 convertible; no new acks.

## RAM / browser ownership
- Free RAM 0.6–1.4 GB (CRITICAL). omniroute server grew 211→707 MB tonight (captcha-agent dependency, live — untouchable); msedgewebview2 11 procs (user apps) + cline-cli harness (~540 MB) fixed costs. This is why the wrapper rarely crosses its 1.4 GB dispatch floor.
- Browser trees: driver child + gate browsers rotate; janitor `0 stray` every minute. No orphans, no cleanup action needed.

## Verified fixes this shift
1. `scripts/lib/q02-single-requisition.ts` (commit `1ce9b04`): row read at `runSingleRequisition()` entry BUSY-retries 4×2.5s — child died on `ERR_SQLITE_ERROR 261` under concurrent writers (b6n44q evidence). Tests 11/11.
2. `scripts/submit-100.cjs` (commit `03969c4`): **SR-DATADOME class exclusion** — 2h ledger: 20 smartrecruiters rows, 0 sends, 19 DataDome blocks (~38s/row at 0% yield + RAM churn per spawn; per-company stall-skip insufficient). loadCandidates drops the whole SR class when ≥6 blocks and zero sends in 2h; re-enters when a send lands. Relaunched on this code: pool 78 rows. `node --check` OK; predicate verified against real ledger (triggers).

## Observations / defects seen
- All recent SR rows: `[SR] DataDome challenge persisted` → clean `pre_submit_blocked` rollback, zero network requests (circuit correct, no phantom sends, no stranding).
- Greenhouse gate evaluations: 37/38 failed at navigation or pre-submit (fields=0/0 batch; Roblox nav-phase fail; AQR parked with prior-submit suspicion → verify receipt before retry) — greenhouse is the top yield tax; only the gate pre-filters recaptcha HTML.
- Wrapper classifications match Q-02 row-log outcomes (no ledger drift observed).

## Blockers
- RAM headroom caps effective concurrency at ~1 lane + gate; msedgewebview2 (11 procs, user apps) and omniroute (~290 MB) are fixed untouchable costs.
- Greenhouse recaptcha-enterprise wall + SR DataDome are the two largest per-row yield taxes; lever/ashby fresh rows are the reliable converters and depend on the hourly hunt refill.
- Poller schedule `enabled:false` — wrapper resurrection beyond this session is not guaranteed; watchdog keeps the gate alive; the driver keeps its own queue.
- `git fetch origin` timed out at 30s (network); push deferred. Campaign records: `out/nightshift-campaign.json` + `out/nightshift-snapshot.json`.

## Exact next action
1. Watch wrapper A's first real dispatch on the new code (next RAM window) and the gate's watchdog relaunch; confirm no regression.
2. Next mail cycle (~05:00 IST): rerun reconcile → match → ack-autoreconcile dry-run; audit CONVERT lines; `--apply` only on strict rule pass.
3. Next hunt refill: verify fresh lever/ashby rows land in the pools and dispatch.
4. Keep this file current per iteration; never duplicate wrappers; never replay ambiguous submissions.
5. On a recurring failure class (≥3 identical rows), reproduce with a synthetic fixture and fix.