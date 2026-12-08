# NIGHTLY HANDOFF — NIGHT-SHIFT-100 (2026-12-09)

Updated: 2026-12-09 04:42 IST (every iteration, atomically). Sanitized: no credentials, no candidate facts, no email contents, no private application evidence.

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

## Counts (snapshot 04:52 IST)
- `applied=481` (verified delta **0**), `preparedDistinct=16` (pre_submit_blocked 15, other 1), `ledgerConfirmed=0`, remaining = **100**
- Ledger A totals: 569 rows — confirmed 18, unconfirmed 386, pre_submit_blocked 152, timeout 9, other 16, valerr 2.
- Ledger B totals: 127 rows — confirmed 1, unconfirmed 80, blocked 54, timeout 2, other 6 (stopped).
- Wrapper A relaunched 04:29 on new code (pool 78, SR excluded); first real dispatch observed 04:50 (child 37960) — working when RAM ≥1.4 GB, skip-loop otherwise; pool exhausts ≈05:21 → relaunch then.
- Driver (43048): 76 curated ids — lever 18, ashby 2, breezy 7, greenhouse 49; sequential Q-02 children, 2nd child in flight (43144).
- Gate: cycling every ~3-6 min (watchdog 3-min restart rule) on greenhouse pool — last cycles: 37/38 eval, 0 fields filled (100% recaptcha-enterprise prefilter skips); waits on fresh converter rows.
- Requeue class drained: `requeue-captcha-parked` returned 0 (304 REQUEUED_CAPTCHA_RETRY already queued; PARKED_CAPTCHA clean subset exhausted by retryCount cap).
- Mail round 04:52: fetch 12 acks (40h), matcher 6 groups/49 rows, strict R1-R4 → **0 convertible, 0 applied** (same 4 groups as 04:22; no new acks). AQR uncertain-dispatch row verified non-applied (no receipt) — correctly never replayed.

## RAM / browser ownership
- Free RAM 0.9–1.35 GB of 7.36 GB (CRITICAL). Wrapper A waits 30s per row and skips below 1.4 GB (currently throttle-skipping its greenhouse-first 78-row pool). Drain ram-gated intermittently.
- Browser trees: driver Q-02 child (live) + wrapper children when RAM allows + gate when up. Janitor: `0 stray tree(s) killed` every minute. No orphans; no cleanup action needed.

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