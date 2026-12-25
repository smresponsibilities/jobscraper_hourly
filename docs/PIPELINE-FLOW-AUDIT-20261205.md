# PIPELINE FLOW AUDIT — 2026-12-05 (pillar by pillar, data flows, health, gaps)

Scope: how work flows from job discovery to a verified submitted application,
which pillar breaks today, what was fixed on 2026-12-05, and what must be
verified next. Evidence: this session's runs (I through Q), the ledgers under
`out/`, and `state/autoapply/portal-review/queue.sqlite`.

## The flow at a glance

```
P1 Board sync            companies.json <- origin/main registry (hourly bot + sync script)
P2 Discovery/hunt        new job rows -> queue.sqlite (status=queued)
P3 Gate selection        prove-100-jobs.ts: queued + zero-attempt paused rows
                         -> host quarantine -> recaptcha prefilter -> lever-gap skip
                         -> employer dedupe -> stringent-first sort -> pool
P4 Liveness pre-sweep    HTTP-only sweep marks dead postings skipped_closed
P5 Fill (runner)         scan+annotate -> classify -> deterministic answers
                         -> widgets -> resolver (last resort) -> fieldsFilled
P6 Submit + receipt      submit click -> network proof / DOM confirmation
                         -> receiptVerified -> markApplied
P7 Strike + handhold     paused rows -> pass-1-struck.jsonl -> drain-handholds
                         -> HANDHELD_SUBMITTED / PARKED_* verdicts
P8 Supervision           watchdog.ps1 (Task Scheduler, 1 min): gate+drain+hub keep-alive
                         poller schedule (every 30 min, GLM): state file + escalation
```
## P1 — Board sync (companies.json)

Flow: origin/main registry -> `sync-github-actions-pillars.ts` -> merge into
local `companies.json` -> feeds discovery of new postings per ATS tenant.

Health: FIXED today. The sync expected a JSON object registry but origin serves
an ARRAY — every sync silently merged nothing. `missingBoards()` now accepts
arrays, dedupes by ats+tenant+site (`boardKey`), writes atomically (temp+rename),
and preserves local entries. Regression: `tests/pillar-registry-sync.test.ts`.
NOT YET VERIFIED in production: the next hourly sync must show `companiesSynced`
and a growing registry.

## P2 — Discovery / intake (queue.sqlite)

Flow: scraped postings -> `applications` rows (status=queued, payload carries
jobUrl/company/title). The gate reads ONLY `queued` + `paused_for_review` rows
with zero submit attempts and no captcha/login blocker.

Health: EXPANDED & SCHEDULED. The queue historically leaned toward Workday rows,
while fast-ATS rows came from the hourly hunt. `scripts/harvest-100-hourly-jobs.ts`
now schedules `runBestJobsHarvest` (`scripts/harvest-best-jobs.ts`), combining
Tier-0/AI-Lab ATS feeds, multi-threaded `scripts/harvest-jobspy.py` unwrapping,
and headed CDP paginated `hiringcafe.com/classic` (`/_next/data/<buildId>/classic.json`)
harvests (`harvestHiringCafeViaCdp`). The poller and watchdog still rely on the
hunt pillar for ongoing intake.

## P3 — Gate selection (prove-100-jobs.ts)

Flow: candidates -> host-health quarantine (>=3 consecutive challenge hosts) ->
recaptcha-enterprise HTML prefilter (greenhouse/lever; first run excluded 40
boards) -> lever cards-scan-gap ledger skip -> employer dedupe per run ->
stringent-first sort -> pool; per-run host captcha cooldown after 2 strikes.

Health: GOOD and measurably saving lanes. 2026-12-05 change: **workday excluded
from the gate pool** (`--ats=greenhouse,lever,ashby,breezy` in
start-gate-runF.cmd) — 96 consecutive workday rows in run Q burned the 300s
budget each with zero conversion while GH/lever/ashby/breezy rows starved.
Revisit workday only when camoufox init is fixed end-to-end.

Open: RAM pressure (0.5-1.2GB free) retires lanes via the new memory guard
(`assessSystemMemoryPressure()`), so realized concurrency is 1-2 lanes most of
the day, not 3.
## P4 — Liveness pre-sweep

Flow: bounded HTTP checks per URL -> dead postings marked `skipped_closed`
(live mode only).

Health: WORKING (run Q: pool=80, closed=0-7 per sweep).

## P5 — Fill (the runner hot path)

Flow: per field — scan+annotate (question harvest, incl. breezy radio groups
and lever sibling labels) -> classify -> deterministic answers.ts rules ->
widgets (selects/radios/checkboxes/typeahead) -> LLM resolver ONLY for the
unresolved remainder (GLM first, failover) -> `fieldsFilled`.

Health: the honesty fix from the audit session is significant: the old
`retainedText` counted ANY non-empty value as retained (Hevo's report counted
a field "filled" while the browser log showed empty required textareas). It is
now exact-match (tel digits-normalized). Expect FEWER false "fully filled"
rows and some new honest `value_not_retained` parks on maxlength-truncating
sites — watch for those; if a real truncation class appears, add a bounded
prefix rule (first 12 chars) back ONLY for maxlength inputs.

Resume & Q&A integrity (WAVE-159 update): static paired builds remain governed
by `selectVerifiedResume`/`verifyResumePair` (`src/resume/verified-edition.ts`)
with specialized role-to-PDF routing (`Security Engineer` -> `DEVOPS_CLOUD_PLATFORM.pdf`,
`Quant Research Development`/`Desk Quant` -> `AI_ML_SYSTEMS.pdf`, `Software Engineer, BPA`
-> `BACKEND_DISTRIBUTED.pdf`). Deterministic no-LLM answers now span 310 rules in
`scratch/lib/value-finder.mjs`, semantic cache rows are validated via `isQaCacheEntrySafe`
(`scratch/lib/llm-cache-bridge.mjs`), and `scripts/audit-qa-retrospective.mjs` runs
inside `scripts/document-qa.mjs` to catch and scrub misresolved Q&As.

## P6 — Submit + receipt

Flow: submit click -> bounded receipt watch (network POST 2xx to the ATS
endpoint, DOM confirmation, form-unmount) -> `hasObservedApplicationReceipt`
-> gate marks the row `applied` (markApplied) and counts the receipt.

Health: the receipt path is the second-biggest lever after fill honesty.
Ashby verifies the `submitApplicationFormAction` shape (run-J evidence);
Greenhouse verifies `/applications` POSTs; post-submit recaptcha 428 parks
correctly (Bjak run-L). Open: the audit found ten recorded submit attempts
without receipts (checkpoints say submissionAttempted=true) — those need the
reconciliation pass before any retry, not another click.

## P7 — Strike + handhold loop

Flow: paused/failed rows -> `pass-1-struck.jsonl` -> `drain-handholds.ts`
(receipt-class first) -> `handholdOne` reruns with submit -> verdicts
(HANDHELD_SUBMITTED / PARKED_* / HANDHELD-FAIL gap lines) -> named gaps become
grounded rules.

Health: materially hardened on 2026-12-05 and extended in WAVE-159 — handhold-job
no longer auto-runs on import, drain ordering is receipt-class first,
`PARKED_FORM_STATE_DIVERGENCE` is sanctioned, and grounded rules cover conditional/PEP/
referral/experience gaps. In the manual CDP lane, `scratch/lib/sr-oneclick.mjs`
now resolves `<oc-button>`/`<spl-button>` slotted shadow DOM, `resume-upload` dropzones,
Angular CVA `blur` binding, `+91` Country Code, and `spl-dropdown-item` city
autocomplete; `scratch/cu-fill.mjs` + `scratch/lib/gh-otp.mjs` + `scratch/cu-run-batch.mjs`
add Workday SPA hydration polling, Candidate Profile OTP, Create Account + IMAP
verification (`workday-accounts.json`), and saved-account priority with fallback.

## P8 — Supervision

Flow: Windows Task Scheduler `jobscraper-watchdog` every minute -> gate
restart (only when log stale >25 min), drain start (RAM-gated), hub keep-alive
(new — the 30-min poller schedule survives UI close), agent heartbeat.
In-chat: 30-minute watcher re-invokes; Cline schedule
`jobscraper-handhold-poller` (free-inference/glm-5.3-flash) every 30 min.

Health: WORKING & ISOLATED. Keep-alive/watcher supervision pairs Windows Task
Scheduler `jobscraper-watchdog` with `D:\cline-auto-resume` two-tab watcher
isolation (`Cline` + `Dots`), explicit `Open Cline` / `Open ChatGPT/Dot` /
`Close Apps` controls, `handover_after_sends: 5` prompt rotation in Cline,
and `stop_on_limit: true` on ChatGPT/Dots with Night Repair clearing
`expected_active`. Watch out: manual restarts or clean doc-verified pushes
remain explicit after multi-file fix batches.
## Where the "0% ready" came from

`readyToSubmit` requires `reachesReviewStep` AND reason "Ready for submission
review" — a marker the runner rarely emits because most rows either bounce at
validation (now honestly counted), park as captcha walls, or reach submit
without the review-step flag. It is a LABELING gap as much as a conversion
gap: the truthful per-pillar metrics are the fill rate (87% in run Q, up from
~78% in run I) and verified receipts (3-8 counted this session).

## Is the DeepSeek-workhorse plan correct?

Yes, with three rules learned from this session:
1. One workhorse per change batch, and it must COMMIT + run tsc/tests before
   handing back — its 2026-12-05 tree sat uncommitted and unverified until
   this audit compiled and tested it.
2. DeepSeek checks/probes/docs (read-heavy); the committed runner does the
   submits — two agents must never drive browsers at once (RAM).
3. Every claim needs a ledger line or report path, else it is a hypothesis.

## Fully-local, non-LLM: already the default where it matters

- The gate runs `AUTOAPPLY_NO_MODEL=1` — zero model calls in the scored path
  (criterion 5 counts them).
- Deterministic answers.ts rules resolve the overwhelming majority of fields;
  the LLM resolver only sees the unresolved remainder, and only in handholds.
- A fully-local option already exists in code (`OLLAMA_MODEL` provider in
  grounded-model.ts) — set `OLLAMA_MODEL` + `OLLAMA_HOST` in `.env` and the
  resolver becomes local; the free-inference GLM chain then never fires.

## Next verifications (in order)

1. Next hourly board sync shows `companiesSynced` and registry growth (P1 fix).
2. Run without workday: per-ATS fill rates for GH/lever/ashby/breezy under the
   strict retention check (watch for a real maxlength-truncation class).
3. Reconcile the ten submissionAttempted-no-receipt rows before any retry.
4. One Lever replay reaching an actual submit attempt (the 10/10-filled,
   0-attempts class) — if it still stalls, trace the submit-click branch with
   [SUBMIT-CAPTURE] live.
5. Workday: only after camoufox init is reproducibly fast.