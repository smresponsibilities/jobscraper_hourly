# Independent application pipeline audit report

Status: complete. Audit executed 2026-12-06, 02:00–02:50 IST against primary checkout
`D:\Jobscraper-next` and comparison checkout `D:\REA`, per
[the audit prompt](LINE-BY-LINE-AUDIT-PROMPT.md). This report is the only file edited.
Updated 02:56 IST after three new HITL commits landed (HEAD moved `69d9260` →
`fbc8d370`) — see the "Audit update" section at the end; findings above were verified
against `69d9260`.

## Provenance

| Item | Value |
|---|---|
| Primary HEAD | `69d9260d844c4172420bf6d72d833c083efb1679` — "fix(captcha): re-tag HITL window title after navigation, 45s vision timeout, save round screenshots" (2026-12-06 00:23:15 +0530) |
| Primary dirty paths relevant to findings | `HANDOFF.md` (M), `docs/GLM-SELF-AUDIT-PROMPT.md` (M), `scripts/check-resume-edition.py` (M); untracked: `docs/LINE-BY-LINE-AUDIT-*.md`, `docs/EIGHT-PILLAR-DELIVERY-20261206.md`, `docs/REPEATED-HANDHOLD-AUDIT-20261206.md`, `docs/SUBMISSION-BLOCKERS-20261206.md`, `docs/CHATGPT-PROMPT-20261206.md`, `scripts/compare-application-cohorts.mjs`, `tests/compare-application-cohorts.test.mjs` |
| Comparison HEAD | `D:\REA` @ `a0edd145d31ffeb9f022c25ec9e9131083f563d5` — "fix(analysis): preserve input diagnostics and reuse JEB contracts" (2026-10-19 18:45:48 +0800); dirty: untracked `mouse_wiggler.ps1`, `mouse_wiggler.py` |
| Live state at audit time | Gate (prove-100) and drain processes were running throughout. All evidence reads were read-only snapshots with timestamps; nothing was killed, queued, dispatched, or scheduled. Concurrent ledger edits during the audit are expected; every count names its read time. |
| REA identity | REA ("Reverse Engineer Anything", `rea-agents`) is a local reverse-engineering MCP/CLI toolchain — it does **not** implement a job-application pipeline. Comparable behaviors exist only for process ownership, lifecycle/cleanup invariants, lock/takeover semantics, fail-closed unknown-state handling, and evidence provenance. |

## Method

Entry points traced from the running loop (Task Scheduler `jobscraper-watchdog` →
`out/watchdog.ps1`; Cline schedule `jobscraper-handhold-poller`; `immortal-supervisor.ps1`
→ `drain-backfill-and-hourly.ts`; `start-gate-runF.cmd` → `prove-100-jobs.ts`) into
producers (`intake.ts`, `sync-github-actions-pillars.ts`), consumers (`runner.ts`,
`worker.ts`, `handhold-job.ts`, `drain-handholds.ts`), persistence (`store.ts`,
`state/autoapply/portal-review/queue.sqlite`, JSON ledgers under `out/`), retries
(`resetEligiblePausedJobs`, drain re-selection), and cleanup (`runner.close`,
`Stop-OrphanedAutomationBrowsers`, gate session removal). Functions cited were read
line by line including early returns and exception paths; claims from the four lead
documents were treated as leads and re-verified in code. The runner (8,401 lines) was
covered by targeted section reads of the load-bearing paths (see coverage ledger),
not a single full pass; stated wherever it matters.

## First verified loss point and highest-impact correction

**Loss point (P6, verified in code): the gate deletes a receipt-bearing session before
the `applied` write commits, and swallows the write error.**

- `scripts/prove-100-jobs.ts:817` — a submitted job (`status: 'submitted'`) never
  matches the struck predicate (requires `paused_for_review|failed|blocked_circuit_break`),
  so `scripts/prove-100-jobs.ts:818-823` (`fs.rmSync(sessionDir, { recursive: true, force: true })`)
  removes the only local receipt/session evidence.
- Only afterward, `scripts/prove-100-jobs.ts:945` — `if (args.mode === 'live' && result.receiptVerified) markApplied(job.id);`
  — writes `status='applied'` on a separate connection, and `scripts/prove-100-jobs.ts:708-719`
  wraps that UPDATE in `try/catch` that warns and continues. A crash or SQLITE_BUSY
  between rmSync and the UPDATE leaves: evidence deleted, row still selectable,
  receipt observed once and gone. The documented Bjak case (verified in run K,
  re-burned in run L) is this failure with the current order already in place — the
  ordering is the defect, not just the crash window.
- REA contrast: cleanup failure must **retain ownership** (`D:\REA\AGENTS.md:19`,
  "Retain ownership of resources whose cleanup failed"); REA attaches unresolved
  identity to cleanup outcomes (`src/process/ProcessOwnership.ts:230-237`). The gate
  has no such rule: deletion is unconditional, the write is fire-and-forget.

**Highest-impact correction:** persist receipt/dispatch evidence (or move the session
dir into a retained `receipts/` area) *before* any session deletion, and make
`markApplied` failure non-terminal-safe (row stays non-terminal, evidence kept)
instead of a warning. Ticket T1. This is the only found defect that can convert a
verified employer submission into a silent duplicate dispatch — the release-blocker
class defined in EIGHT-PILLAR-DELIVERY-20261206.md.

Second loss point, same class (P5/P6 boundary, verified): on a hard timeout the gate
synthesizes a zero-field report. `prove-100-jobs.ts:786-811` catch block builds
`fieldsFound: 0, actions: []` even though the runner persists real progress to
`partial-report.json` (`runner.ts:3396-3430+`, written precisely "so the drain reads
it instead of reporting synthetic zeros"). The gate never reads that file for the
result; the synthesized reason (`"... timed out after Xms (last progress: ...)"`) does
not match `STRUCK_RE` (`prove-100-jobs.ts:702`), so with `fieldsFilled >= 1` the job
is still not struck and `:818-823` deletes the session — the reachable replay path
described in REPEATED-HANDHOLD-AUDIT-20261206.md §3, confirmed as code, not just
hypothesis. Ticket T2.

## Checked behaviors that verified clean

- **Duplicate-dispatch guard on resume is real and fail-closed.** `runner.ts:6284-6300`:
  unreadable/invalid checkpoint → `paused_for_review` ("review before retrying");
  checkpoint for a different job with a prior attempt → `paused_for_review`
  "Session contains an unresolved submission for another application".
  `runner.ts:6302-6317`: saved confirmation URL → no new submission, receipt
  reconciliation only. `runner.ts:6327-6343`: saved `submissionAttempted` carried
  forward; only a verified receipt (incl. Workday reconcile `runner.ts:6341`) can
  mark `submitted`.
- **SQLite writes are transactional.** `store.ts:29` WAL; `store.ts:123-131` wraps
  writes in `BEGIN IMMEDIATE` (matches SQLite documented semantics — References §R1).
  `worker-lock.ts:6-15` reuses the same primitive as a lock-acquisition mutex.
- **Dry-run does not mutate the queue from the gate.** `prove-100-jobs.ts:298`
  `readOnly: !live`; `markClosed` undefined in dry-run (`:301`).
- **Liveness closed-marking is narrow.** `tiered-fetcher.ts:365-377`: 503/502/
  maintenance → `retry`; 404/410/Workday-403 → `skipped`. `liveness-sweeper.ts:63-69`
  closes only on 404/410 or a closed-page marker; probe failure fails open to
  `live: true` (`:71-74`, `:102-105`) — correct direction for an audit.
- **HITL pause preserves state.** `hitl-popup.ts:50-67` visible popup reusing the
  session's storage state; `:231-243` saves storage state back in `finally`; `:74-80`
  re-tags the window title on navigation (the 2026-12-05 blind-agent fix is present at
  HEAD; the `timeoutMs` TDZ the poller logged at 23:19 IST is gone — `:40-46` declares
  `timeoutMs` before first use).
- **Receipt matcher is conservative at the Ashby/Greenhouse shapes that matter.**
  `guardrails/submit-receipt.ts:66-118` verifies an Ashby GraphQL receipt only on an
  application id or `FormSubmitSuccess` under a submit-named key (draft-save mutations
  rejected), rejects non-empty `validationErrors` (`:82`); `:119-138` verifies
  Greenhouse only on an `application_submission`-shaped body; DOM confirmation is
  disqualified by a mounted challenge or a visible validation error (`:180-181`).
- **Intake is idempotent on replay.** `intake.ts:103-110` deduplicates the catalogue by
  `canonicalRequisition` key; `:130` re-processes known rows only when the row is
  `skipped` for one of six named reversible reasons; `:63-65` writes the snapshot via
  temp+rename; `:149-155` appends per-run totals to `intake-history.jsonl`.

## Answers to the required checks

### 1. Where do eligible requisitions stop? Is 90/100 supported?

**No — 90 review-ready per 100 frozen eligible is not supported by any measured
cohort.** Numerators, denominators, unknowns:

| Cohort (frozen at) | Eligible evaluated (denominator) | Replaced (out of denominator) | Review-ready / validated (numerator) | Actual dispatches | Distinct employer receipts |
|---|---|---|---|---|---|
| 27-job live cohort, 01:20 IST Dec 6 (SUBMISSION-BLOCKERS-20261206.md) | 27 | 5 | **0** | 0 | 0 (receipt-per-dispatch undefined) |
| Current gate report, read 02:07 IST (`out/prove-100-report.json`, live) | 10 | 4 (excluded from metrics) | **0** (`readyRate: 0`) | 0 (`submitAttempts` absent → 0) | 0 (`receiptRate: 0`) |
| Queue snapshot 02:05 IST (`report-live-status.mjs --half-hour`) | n/a — queue state: applied 446 (lifetime), paused_for_review 965, queued 3,531, failed 98 | — | 0 completions in the 30-min window; `lastCompletedAt` 2026-12-03 | 0 confirmed in window | — |

Where they stop, from the two cohorts and code:

1. **Required-field validation** — 14/27 in the 01:20 cohort stopped at validation or
   unanswered fields (Megaport 23/23 "filled" with an empty required textarea; Zeta
   current CTC 14/15). The current 10-job report still shows `OTHER:paused_for_review: 5`.
2. **Timeout/stall** — 8/27 at 01:20; 4/10 in the current report (`TIMEOUT_OR_STALL`);
   evidence for these is destroyed by T2 before it can be read.
3. **Navigation stalls** — 4/27 "Next did not change form"; 1 zero-field pause.
4. **Field-count honesty** — the 90% fill figure (279/310) is real but conceals
   stringent full-fill: 2/18 large forms at 01:20; current report `stringentFullRate: 40%`
   (2/5 forms ≥6 fields fully filled), `meanFillRate: 95.7%`.
5. **Dispatch/receipt** — zero submit attempts recorded in either cohort; the receipt
   path is untested at cohort scale (Bjak is the only verified employer receipt in the
   recent runs; lifetime `applied` 446 is not receipt-auditable per the ledgers).
6. **Supply filters** — no Greenhouse/Ashby rows evaluated in either cohort despite
   both configured (`prove-100-jobs.ts:141-144` excludes SmartRecruiters/`other`;
   quarantine + lever-gap prefilters `:87-214`); exclusion counts per rule are logged
   only as aggregate console lines, not persisted — the SUBMISSION-BLOCKERS "capture
   eligible counts before and after each filter" check remains unimplemented.

### 2. Locks, overlap, duplicate entries, replay after uncertain dispatch, deletion order

- **Stale-lock takeover, drain** — `drain-handholds.ts:57-62`: existence+mtime check,
  then write: two launchers can both pass (TOCTOU); no renewal inside the loop, so a
  run older than 12 minutes looks dead to the next launcher; `:65-67` `finally`
  removes the lock unconditionally — a slow first drain deletes the successor's lock.
  The worker lock that *does* this correctly exists one directory over
  (`worker-lock.ts:17-43`: `wx` create under a SQLite `BEGIN IMMEDIATE` mutex +
  owner-PID liveness check; `worker-lock.ts:45-50` release re-checks owner PID) and
  the main drain uses it (`drain-backfill-and-hourly.ts:471-480`), but the handhold
  drain does not.
- **Overlapping gate and drain** — three launch owners are live simultaneously:
  `watchdog.ps1` (1-min cadence; starts gate when zero prove-100 procs + log age >3 min
  `:12-25`, starts drain when none + newest drain log >10 min + RAM ≥1.1 GB `:27-40`),
  the Cline poller (30-min; its own state notes launching `start-drain-pass2.cmd` and
  `start-gate-runF.cmd`), and `immortal-supervisor.ps1` (relaunches the drain worker;
  supervisor lock acquisition is properly atomic+PID-verified, `:254-287`). The poller's
  2026-12-05 20:25 note records the historical collision ("Sigmoid ran in both drain7
  and drain-17"). Current sole protection for the handhold drain is the defective 12-min
  lockfile above.
- **Duplicate queue entries** — intake dedupes by canonical requisition (`intake.ts:103-110`,
  `:120-130`); the gate dedupes one candidate per canonical employer key per run
  (`prove-100-jobs.ts:215-228`) and skips drain-owned rows (`:173-192`). Cross-process
  claim atomicity for the *same* job rests on `queue.markApplying` (`drain-backfill-and-hourly.ts:1627-1632`)
  which is transactional (store.ts) — but the gate does not claim rows at all; it only
  excludes `submissionAttempted` paused rows (`:146-151`), so a gate and a drain can
  evaluate the same row concurrently (observed live at 02:01–02:04: gate PIDs +
  drain PIDs both running while the poller considered the same Welo row).
- **Replay after uncertain dispatch** — protected at the runner level (verified above);
  the *drain* still routes "no receipt|unconfirmed|verify manually" rows into
  `handholdOne`, which sets `submit: true` (`drain-handholds.ts:86-89`,
  `handhold-job.ts:102`) — the anti-duplicate burden sits entirely on the runner guard;
  the drain adds no attempt-identity check of its own before re-dispatching.
- **Timeout evidence / deletion order** — T2 above. The drain itself does not delete
  session dirs (only a lane lockfile, `drain-backfill-and-hourly.ts:1799`); the gate is
  the deleter.
- **Detailed outcomes survive parking?** Partially. `handhold-job.ts:164-185` writes a
  detailed `HANDHELD-OUTCOME.json` (attemptId, submission telemetry, full failures
  list); the drain's `park()` then overwrites the same file with a 4-field disposition
  (`drain-handholds.ts:44-49`). For `PARKED_UNRESOLVED` the first 5 failures are copied
  into the ledger note first (`:102-110`), but attemptId and the full failures array
  are lost. `pendingEntries()` checks file existence once at startup (`:30-42`), so two
  concurrent drains act on identical snapshots. Ticket T3.

### 3. Cline poller: configured model vs evidence, cadence, overlap, stop conditions

| Question | Evidence |
|---|---|
| Configured model | `free-inference/glm-5.3-flash` — verified two ways: run reports in `%USERPROFILE%\.cline\cron\reports\*.md` (`model: free-inference/glm-5.3-flash`, three runs read) and `scripts/audit-cline-poller.ps1:28` contract check |
| Actual invocation evidence | Three `status: done` scheduled runs read (19:30, 20:00, 20:30 UTC = 01:00/01:30/02:00 IST Dec 6); `audit-cline-poller.ps1` returned exit 0 with all 9 checks true at 02:06 IST, `latestScheduled` 20:30:05 UTC `done` |
| Cadence / next eligible | `*/30 * * * *`, timezone `Asia/Kolkata`, serialized (`maxParallel: 1`), per-run `timeoutSeconds: 900`; `nextRun` = 21:00:00 UTC = 02:30 IST at snapshot time |
| Watchdog overlap | Task Scheduler `jobscraper-watchdog` fires every 1 minute (`schtasks` verified: Last Run 02:04:01, Last Result 0, `out\watchdog.ps1`), and itself restarts the Cline hub daemon and a headless Cline chat when heartbeats go stale (`watchdog.ps1:42-74`). So a *model-based* poller (30 min) overlaps a *deterministic* supervisor (1 min) plus `immortal-supervisor.ps1` — three owners can each start the gate/drain; only file locks (defective for drain, see §2) separate them |
| Stop conditions | Poller: 900s timeout, no schedule-level stop flag found; drain worker: `STOP_AUTOAPPLY.flag` + time budget (`drain-backfill-and-hourly.ts:477-494`); supervisor: same flag (`immortal-supervisor.ps1:208-210`); watchdog: never kills, only starts (`watchdog.ps1:3`) |
| `aggregateSubmits` counter | `out/active-handhold-state.json` shows `aggregateSubmits: 9` frozen across ≥8 cycles while the handheld ledger records **1** `HANDHELD_SUBMITTED` — the counter is not derived from unique receipts/attempt IDs, exactly the double-count risk REPEATED-HANDHOLD-AUDIT-20261206.md §"Finding" warned about. Do not quote 9 as submissions. |

**Can deterministic local checks replace each model decision?** Most of what the poller
does each cycle is already deterministic — process detection, log age, ledger scans,
RAM gates, entry-file writing — and is duplicated by `audit-cline-poller.ps1` (pure
PowerShell, exit 0 today) and `watchdog.ps1`. The only genuinely model-judgment step
is choosing *which* struck entry to handhold and writing the natural-language scan
notes in `active-handhold-state.json`. A deterministic pre-filter already exists
(`drain-handholds.ts:39-41,78-120` receipt/validation/captcha classification); the
model adds ordering judgment on ties and prose telemetry. Replacement is feasible for
~90% of cycles (the 02:01 IST note itself concluded "0 eligible … nothing to rerun" —
a query, not a judgment).

**Evidence that would justify GLM/DeepSeek:** per-run records of (a) decisions made
(entry chosen, why), (b) cost/latency per run, (c) escalation accuracy (handhold
attempted where a deterministic rule would have parked, and it converted). None of the
three is currently persisted per run — the state file keeps free-text notes keyed by
poll timestamp only. Until then the model choice is unproven either way; the current
`glm-5.3-flash` contract is at least verified live and serialized.

### 4. Chrome process attribution (single read-only snapshot, 02:06:04 IST)

Method: `Win32_Process` for chrome/camoufox/firefox + parent-chain walk to node owners
(`prove-100`, `drain-handholds`, `drain-backfill`, `captcha-agent`, `handhold-job`);
`WorkingSetSize` (WS) vs `Get-Process.PrivateMemorySize64` (PM). One snapshot; no leak
claim possible or made; nothing was killed.

| Owner tree | Processes | WS total | PM total | Composition |
|---|---|---|---|---|
| `prove-100-gate` (root PID 37996) | 9 | ≈714 MB | ≈361 MB | browser-main 138/53, 4×renderer 456/255, gpu 50/22, 2×utility 62/27, 1 small helper 8/2 |
| Unknown (parent chain ends at non-matching PID 17172) | 5 | ≈39 MB | ≈157 MB | browser-main 20/76, gpu 7/35, 2×utility 9/21, renderer 3/15 |
| camoufox/firefox | 0 present | — | — | no Workday lane active in snapshot |

Unknown attribution: the 5-process tree under PID 17172 carries no automation marker in
its command line and no node ancestor matched the automation patterns — per the audit
rules it is recorded as **unknown**, not assumed to be the user's browser and not
counted against any lane. `immortal-supervisor.ps1:121-146` would reap exactly such a
tree only if its *parent died* while its cmdline matched automation markers; the
user-profile guard (`:134`) excludes `--profile-directory="Default"`. REA's rule — a
PID plus executable path does not establish ownership (`REA AGENTS.md:19`;
`ProcessOwnership.ts:222-228` requires a per-run `REA_PROCESS_RUN_ID` token before any
signal) — is stricter than every reaper in this repo (`Stop-OrphanedAutomationBrowsers`
uses cmdline+dead-parent; drain's `reapOrphanedAutomationBrowsers` similar). Ticket T5.

### 5. Historical-question replay (read-only), question taxonomy, résumé

Side-effect inspection first: `replay-historical-questions.ts:45-106` is a pure
function over the ledger + profile (no writes anywhere in the module; verified by
reading all 132 lines), then executed:

```
node --import tsx scripts/replay-historical-questions.ts   # exit 1 (gate fails by design)
total 289 | resolved 102 | skipped 0 | excluded 0 | unresolved 187
missingFactReferences 24 | malformed 0 | independentlyVerified 0
```

(Q-01 in EIGHT-PILLAR-DELIVERY recorded 285/101/184/24 a few hours earlier — the
ledger grew by 4 entries during the evening runs; both snapshots are labeled, neither
is lifetime.)

- **New/reopened:** the 4-entry delta since 20:35 IST; the ledger's `PARKED_*` verdict
  classes also grew (`RECAPTCHA_GATED_AMBIGUOUS`, `PARKED_RECAPTCHA_GATED`,
  `PARKED_PAGE_STATE_DIVERGENCE` — 1 each, read 02:07 IST).
- **Repeated:** 39 of 126 distinct URL strings appear twice or more in the 167 object
  records (4 legacy string records remain — still unkeyed, still breaking object-only
  readers).
- **Conditional/behavioral/unsupported:** the poller's own scans name the live
  unsupported set — pronouns ×10 and ethnicity ×10 (required:false, no matching option),
  work-authorization ×2, Cisco/AWS essays ×3 (no grounded facts), `current_salary`
  policy-gated despite `profile.professional.currentSalary` existing, location typeahead
  `field_timeout_quarantined`. Grounded salary/notice-period phrasings the replay
  depends on are present in `answers.ts` (`:215,239-242,327-349,392,549-550,667-668`),
  consistent with the Zeta/Megaport claims; **zero independently verified answers**
  (`independentlyVerified: 0`) — no owner-reviewed `verifiedExpectedValue` exists yet.
- **Résumé:** the 9 PDF/Word pairs and routing tests are prior evidence
  (SUBMISSION-BLOCKERS-20261206.md "Résumé" section); this audit adds only that the
  master-fallback risk it names (page-wide Remove button attribution) is still covered
  by no fixture in this repo — `grep` for `Remove` in tests found no attachment-scoped
  fixture. No contact details or sensitive answers are copied into this report.

### 6. Human-verification pages pause and preserve state

Verified in code, no bypass pursued, no solver jobs run, no submissions made:

- Lever-class visual grid: `captcha.ts:556-566` returns
  `unsolved_visual_challenge` with a *named* deferral code (`visual_grid_unsolved` /
  `solver_unreachable`, `:36-43`) — the runner parks instead of guessing.
- The HITL popup (`hitl-popup.ts`) is the pause-for-human path: visible window, yellow
  banner naming the required action (`:124-158`), 75s default / 180s agent budget,
  token polling (`:186-227`), state preserved via storage-state round-trip in
  `finally` (`:231-243`) and the main session's `sessionDir` checkpoint. Concurrency
  is guarded by a module mutex (`:36,44,243`).
- The captcha agent (`captcha-agent.mjs`) only clicks inside that popup window and
  self-logs every round + screenshot (`:21-37,127-158`); `out/captcha-agent.log` tail
  (02:0x IST) still shows `round 1: clicks=0 done=true` — the vision model has yet to
  click a tile in any logged engagement, matching CHATGPT-PROMPT-20261206.md's
  "zero rounds produced clicks>0".

## Pillar comparison table (names from EIGHT-PILLAR-DELIVERY-20261206.md)

| Pillar | Verdict | Deciding evidence (primary repo) | REA counterpart (a0edd145) |
|---|---|---|---|
| P1 Registry integrity | **verified** (code+test; no live sync exercised) | `sync-github-actions-pillars.ts:17-27` dedupes by `boardKey`, preserves local rows; `:127-129` atomic temp+rename write; duplicate casing/two-sites covered by `tests/pillar-registry-sync.test.ts:6-11`. Gap: per-run added/duplicate/rejected counters are not written separately (ticket backlog step 3 unimplemented). | n/a — REA has no board registry |
| P2 Intake accounting | **verified** (idempotency), **unknown** (per-ATS reconciliation totals) | `intake.ts:103-110,120-146` canonical-key dedupe + reversible-reason reprocessing; `intake.ts:149-155` writes totals+reason histogram per poll. Per-ATS split not produced; replay-twice test absent. | n/a |
| P3 Selection and ownership | **failed** (claim not atomic across gate and drain) | Drain claims via transactional `queue.markApplying` (`drain-backfill-and-hourly.ts:1627-1632`); the gate never claims (`prove-100-jobs.ts` has no `markApplying` call) and only filters terminal/submitted rows (`:146-151`) — same row evaluable by both, observed live 02:01–02:04 IST. Handhold-drain lock defective (§2). No per-rule exclusion counters persisted. | REA requires single-owner claims with run tokens (`ProcessOwnership.ts:16-33`); no equivalent in gate |
| P4 Liveness | **failed** (one mislabel path), otherwise sound | Closed marking narrow (§"verified clean"); **defect:** `liveness-sweeper.ts:24-31` maps *any* preflight `skipped` to `live:false`, and `prove-100-jobs.ts:324-331` then writes `skipped_closed` — so `exceeds_max_experience` (`tiered-fetcher.ts:470-478`), `unsupported_proprietary_portal` and `board_root_not_requisition` skips are recorded as if the posting closed. Temporary-failure (`retry`) rows are kept live — good. | n/a |
| P5 Required fields and documents | **failed** (accounting can report success on an invalid form; timeout evidence destroyed) | `Megaport 23/23`-class failures persist (0 ready in both cohorts); gate timeout path zeroes evidence (T2); `partial-report.json` exists but unread by gate. Grounded-answer machinery present (`answers.ts:549-550,667-668`; fabrication detector `prove-100-jobs.ts:351-395` now digit-run based) and `llmCalls: 0` in dry-run holds. | n/a |
| P6 Receipt and recovery | **failed** (deletion-before-commit T1; counter not receipt-keyed §3) | `prove-100-jobs.ts:818-823` vs `:945`; `:708-719` error swallow. Matcher itself conservative (§"verified clean"). Drain path writes `applied` only on receipt (`drain-backfill-and-hourly.ts:1854-1857`, reconcile `:699`). | REA: retain-ownership + unresolved-identity rules (`AGENTS.md:19-21`, `ProcessOwnership.ts:230-237`) directly contradict the gate's order |
| P7 Handhold disposition | **failed** (evidence overwrite; lock race; retry policy not evidence-gated) | `handhold-job.ts:164-185` detailed outcome → overwritten by `drain-handholds.ts:44-49`; lock §2; receipt-class rows re-run with `submit:true` on unchanged facts (`:86-89` + `handhold-job.ts:102`) — only the runner guard prevents a second dispatch. | REA keeps original evidence immutable and appends outcomes; no counterpart needed to see the violation |
| P8 Runtime and supervision | **verified with named gaps** | Launch owners: watchdog (1-min), poller (30-min), supervisor (loop) — overlap real but each launch is gated (§3). Supervisor lock atomic+PID-verified (`immortal-supervisor.ps1:254-287`); worker lock proper (`worker-lock.ts`). Gaps: orphan reaper uses cmdline+dead-parent without an owner token (T5); memory budgeting across gate+drain is per-side only; no worker-PID↔browser-root↔attempt correlation artifact. | REA `src/process/ProcessOwnership.ts` is the reference implementation the reapers should adopt (token-validated cleanup, `:239-240`) |

## Source coverage ledger

**Read fully, line by line (primary):** `scripts/drain-handholds.ts` (1-131),
`scripts/handhold-job.ts` (1-236), `scripts/replay-historical-questions.ts` (1-132),
`scripts/prove-100-jobs.ts` (1-971), `scripts/sync-github-actions-pillars.ts` (1-170),
`scripts/captcha-agent.mjs` (1-159), `out/watchdog.ps1` (1-83),
`scripts/audit-cline-poller.ps1` (1-37), `src/autoapply/worker-lock.ts` (1-50),
`src/autoapply/attempt-deadline.ts` (1-285), `src/autoapply/guardrails/liveness-sweeper.ts`
(1-112), `src/autoapply/guardrails/submit-receipt.ts` (1-224),
`src/autoapply/watchdog-timer.ts` (1-141), `src/autoapply/hitl-popup.ts` (1-245),
`src/autoapply/intake.ts` (1-158), `src/autoapply/captcha.ts` (1-567),
`tests/pillar-registry-sync.test.ts` (1-11), `tests/compare-application-cohorts.test.mjs`
(3/3 pass run).

**Read in relevant sections (not full files):** `src/autoapply/runner.ts` — 6040-6100
(run entry, cancel guard), 6195-6345 (checkpoint bootstrap/load, previous-submit guard,
liveness), 3390-3430 (checkpoint+partial-report writer), plus targeted searches
(submit-receipt wiring 7954-8250, markApplied absent); `scripts/drain-backfill-and-hourly.ts`
— 240-290 (lock liveness), 470-500 (acquire), 1615-1660 (claim+bootstrap checkpoint),
plus grep-verified transitions (skips 1071-1080,1216,1236,1318,1399,1438,1870; 503
1390,1874; markApplied 699,1854-1857); `src/autoapply/tiered-fetcher.ts` (1-499);
`scripts/immortal-supervisor.ps1` (1-385); `src/autoapply/rea-bridge.ts` (1-55).

**REA (comparison):** `README.md` (1-150), `AGENTS.md` (1-120),
`src/process/ProcessOwnership.ts` (200-240 verified firsthand; 16-33, 222-228 via
structured subagent pass), `docs/tool-design.md` lifecycle section and
`src/process/*.test.ts` via subagent (line cites above verified where quoted).

**Evidence artifacts read:** `out/prove-100-report.json` (metrics/buckets/byAts, 02:07
IST), `out/pass-1-struck.jsonl` + `out/pass-1-handheld.jsonl` (counts 176/171, 02:07),
`out/active-handhold-state.json` (02:05), `out/watchdog-heartbeat.log` tail,
`out/captcha-agent.log` tail, queue.sqlite status counts via `report-live-status.mjs`
(02:05), `schtasks` watchdog task detail, `%USERPROFILE%\.cline\cron\reports\*.md` (3).

**Explicitly unread / unreachable / generated / unavailable:**
- Unread: the rest of `runner.ts` (~6,900 lines: answers resolution internals,
  widgets, resume builder), `answers.ts`/`validation-healer.ts`/`widgets.ts` bodies
  (spot-checked only), `store.ts`/`autoaply.ts` full bodies, `dashboard-server.ts`,
  `overnight-error-logger.ts`, `session-pool.ts`, `self-learning.ts`, all `gen-*.test.ts`
  beyond name level, `src/resume/*`, hunt/discovery scripts.
- Generated (not audited as source): `web/public/data/*.json`, `dist/`, REA
  `skills/`, `docs/public/product-catalog.json`.
- Unavailable: employer-side confirmation data (no mailbox inspection performed),
  historical `run-history.jsonl` totals (only current snapshot taken),
  `%USERPROFILE%\.cline` schedule DB internals (read via exported reports only).
- No repository-wide coverage is claimed from keyword searches; every grep result used
  above was confirmed by reading the cited lines.

## Actual command outcomes (vs proposed tests)

| Command (run 02:03–02:12 IST) | Outcome |
|---|---|
| `node scripts/report-live-status.mjs --half-hour` | JSON snapshot (§1 table) |
| `node --import tsx scripts/replay-historical-questions.ts` | exit 1; 289/102/187/24 (§5) — read-only confirmed |
| `powershell -File scripts/audit-cline-poller.ps1` | exit 0, 9/9 checks true (§3) |
| `node --test tests/compare-application-cohorts.test.mjs` | 3/3 pass |
| `node --import tsx src/selftest.ts` (selftest, background, finished ~02:12) | "all checks pass" |
| `schtasks /query /tn jobscraper-watchdog` | Ready, every 1 min, Last Result 0 |
| Chrome attribution snapshot (Win32_Process walk) | §4 table |
| Proposed-only (not run): cohort freeze of 100 requisitions, Megaport/Zeta Lever
fixtures, injection of timeout-after-3-fills, two-concurrent-claim fixture | see tickets |

## Prioritized tickets

Existing tickets are cross-referenced, not duplicated: T1/T2 implement
SUBMISSION-BLOCKERS-20261206.md fix-items 5 and 3; T3 implements
REPEATED-HANDHOLD-AUDIT-20261206.md fix-order 1-2; T4 implements EIGHT-PILLAR
Q-02. P1/P2 acceptance gaps stay in the EIGHT-PILLAR table (no new ticket).

### T1 — Commit the receipt before deleting evidence (P6) — priority 1
- **Responsible path:** `scripts/prove-100-jobs.ts` (`runJob` cleanup, `markApplied`).
- **Failure case:** submitted job → session rmSync (`:818-823`) → crash/SQLITE_BUSY
  before `markApplied` (`:945`, errors swallowed `:708-719`) → evidence gone, row
  re-selectable, duplicate dispatch risk.
- **Steps:** (1) in `runJob`, before any `rmSync`, if `receiptVerified`, copy the
  session dir to `out/receipts/<jobId>:<attemptId>/` (or rename instead of rm);
  (2) call `markApplied` inside `runJob` before cleanup, not in the lane loop;
  (3) make `markApplied` failure set `result.receiptVerified = false` + keep the copy,
  so metrics never count an uncommitted win.
- **Temporary fixture:** pre-seed `out/prove-100-sessions/<id>/` with a fake
  `HANDHELD-OUTCOME.json` + receipt marker; run the gate in dry-run against a temp DB.
- **Command:** `node --import tsx scripts/prove-100-jobs.ts --target=1 --mode=dry-run --ats=lever` (temp STATE_DIR).
- **Expected:** with an injected crash between rm and write, the receipt copy still
  exists and the row is not `applied`; with no crash, exactly one receipt copy per job.
- **Negative regression:** test that `markApplied` throwing leaves status non-applied
  and evidence present (extend `tests/compare-application-cohorts.test.mjs`-style node:test).
- **Metric:** `verified receipts where evidence survives restart == 1.0`.
- **Rollback:** revert order swap only; no schema change.

### T2 — Merge partial evidence into timeout results (P5) — priority 1
- **Responsible path:** `scripts/prove-100-jobs.ts:786-811` (catch) + `:817` (STRUCK_RE).
- **Failure case:** hard timeout discards `partial-report.json` (`runner.ts:3396-3430`),
  synthesizes zero-field report, STRUCK_RE misses "timed out", session deleted —
  replay path.
- **Steps:** (1) on catch, read `<sessionDir>/partial-report.json`; if `jobId`
  matches the current attempt, merge `fieldsFound/fieldsFilled/actions/phase timings`
  into the synthesized report; (2) add `|timed out|deadline` to `STRUCK_RE`; (3) skip
  session deletion when a partial for the *same* attempt exists.
- **Temporary fixture:** session dir with stale attemptId partial + current partial;
  assert stale credit rejected, current 3 fills retained (SUBMISSION-BLOCKERS item 3
  acceptance, reused verbatim).
- **Command:** unit test first (`node --test`), then one dry-run gate job with
  `AUTOAPPLY_IDLE_STALL_MS=1000` to force a timeout.
- **Expected:** timeout row reports `fields=3/7`-style retained counts, names last
  control; session retained; struck entry appended.
- **Negative regression:** stale-attempt partial must not be merged (identity check).
- **Metric:** `TIMEOUT_OR_STALL` rows with `lastVerifiedProgress` preserved = 100%.
- **Rollback:** revert STRUCK_RE addition only.

### T3 — Atomic claim + append-only dispositions for the handhold drain (P3/P7) — priority 2
- **Responsible path:** `scripts/drain-handholds.ts` (lock, `park`, `pendingEntries`).
- **Failure case:** TOCTOU lock + unconditional `finally` removal + no renewal (§2);
  `park()` overwrites the detailed outcome; startup snapshot race.
- **Steps:** (1) replace the 12-min lockfile with `acquireWorkerLock('out/drain.lock', isPidRunningNode)`
  from `worker-lock.ts` (already proven; keep a fresh-mtime fallback only for crash
  recovery where owner PID is dead); (2) `park()` writes
  `HANDHELD-OUTCOME.json` once (rename to `HANDHELD-DISPOSITION.json` for the verdict)
  and appends to the ledger with `attemptId` + `requisitionKey`; (3) re-check
  `pendingEntries()` before each entry, not once at startup.
- **Temporary fixture:** two concurrent `drain-handholds --dry-run` processes against
  a struck-ledger copy; a session dir pre-dated 13 minutes with a live owner PID.
- **Command:** `node --import tsx scripts/drain-handholds.ts` twice concurrently.
- **Expected:** exactly one drain processes; the 13-min live-owner case is *not*
  taken over; disposition and detail files both present.
- **Negative regression:** killed owner (dead PID) IS taken over within one cycle.
- **Metric:** repeated-verdict rate in `pass-1-handheld.jsonl` (39/126 URL dups today)
  → 0 new repeat verdicts per cohort.
- **Rollback:** none needed beyond reverting the lock swap.

### T4 — Single-requisition Q-02 mode that preserves history — priority 2
- **Responsible path:** `scripts/submit-verified-ready-jobs.ts` (per Q-02 it clears
  attempted-job records and targets 175 — unusable for a one-job proof).
- **Steps:** add `--job <id>` mode: preserve attempt history, re-check canonical fit +
  live required-field validity, stop on any unapproved attestation, dispatch at most
  once, count `submitted` only with employer confirmation. (Implementation spec is
  EIGHT-PILLAR Q-02 — not duplicated here.)
- **Fixture/command/expected:** stale ready row → zero outbound submissions;
  uncertain prior dispatch → zero; valid fresh row → exactly one dispatch.
- **Negative regression:** any second dispatch in the same attempt = test failure.
- **Metric:** dispatches per run ≤ 1; history rows before == after on the zero paths.
- **Rollback:** flag-gated; default path untouched.

### T5 — Owner-token reaping (P8) — priority 3
- **Responsible path:** `immortal-supervisor.ps1:121-146` (`Stop-OrphanedAutomationBrowsers`),
  drain `reapOrphanedAutomationBrowsers`.
- **Failure case:** kill decision = dead parent + cmdline marker; a PID-reused or
  unrelated browser with a matching cmdline (or a user browser whose parent died) can
  be reaped; the §4 snapshot shows 5 processes whose ownership is already unknown to
  the current heuristics.
- **Steps:** tag every automation browser at launch with `--autoapply-owner=<runId>`
  (env or arg), persist `<runId>` → (worker PID, attempt) in the session dir; reap only
  processes whose owner token matches a dead worker run AND whose parent is dead. This
  mirrors REA's `REA_PROCESS_RUN_ID` token check (`ProcessOwnership.ts:222-228,239-240`)
  — adopt the invariant, not the code.
- **Fixture:** spawn a marker-carrying chrome + an unmarked chrome; kill the worker;
  run the reaper; expect exactly one death (simulated with `--user-data-dir` temp
  profiles; nothing live touched).
- **Command:** targeted PowerShell test invoking the reaper function body.
- **Expected:** unmarked survivor; marked orphan reaped; result logged with the token.
- **Negative regression:** live worker with matching token must never be reaped.
- **Metric:** unknown-attribution browser processes after cleanup = 0.
- **Rollback:** revert to cmdline-only behind a flag.

### T6 — Persist per-rule exclusion counters (P3 acceptance) — priority 3
- **Responsible path:** `prove-100-jobs.ts` (`loadCandidates`, `preSweep`), drain
  selection block (`drain-backfill-and-hourly.ts:1071-1080,1216-1236,1318-1438`).
- **Steps:** append one JSON line per selection pass to
  `out/selection-accounting.jsonl`: {at, stage, rule, count} — including the
  recaptcha/quarantine/lever-gap prefilters and the P4 mislabel fix (close only on
  definitive closure; write `skipped:<reason>` for everything else, replacing the
  `skipped_closed` mislabel at `prove-100-jobs.ts:324-331`).
- **Fixture/command/expected:** two-ATS temp DB, one closed + one exceeds-4-years row
  → one `skipped_closed`, one `skipped:exceeds_max_experience`; totals reconcile.
- **Negative regression:** dry-run produces zero DB writes (already true for gate —
  keep it true).
- **Metric:** sum(rule counts) + pool size == candidates scanned, every pass.
- **Rollback:** append-only; delete the file to roll back.

## References (external, accessed 2026-12-06)

- **R1 — SQLite transaction control**, https://www.sqlite.org/lang_transaction.html
  (page updated 2026-02-18). Applicability: confirms `BEGIN IMMEDIATE` starts the
  write transaction immediately and that only one write transaction may run at a time;
  in WAL mode `EXCLUSIVE` ≡ `IMMEDIATE`. Supports the verdict that `store.ts:123-131`
  and `worker-lock.ts:6-15` are sound, and that the gate's cross-connection
  rmSync→UPDATE sequence is the unguarded step, not the SQL itself. Limitation:
  documents SQLite semantics, not Node `node:sqlite` bindings.
- **R2 — Playwright isolation**, https://playwright.dev/docs/isolation ("Isolation").
  Applicability: browser contexts are "isolated clean-slate environments"; each test
  gets its own context (localStorage/cookies isolated). Supports the runner's
  per-job context isolation and the HITL popup's separate-context storage-state
  round-trip. Limitation: test-runner framing; the pipeline uses patchright contexts
  manually, so isolation is by construction, not by test runner.
- **Chromium process model** (browser/main + renderer + GPU + utility separation):
  used only to classify the §4 snapshot; not fetched during this audit — **unverified
  external comparison**, classification relies on `--type=` command-line switches
  observed directly.
- **Official ATS documentation** (Greenhouse/Lever/Ashby endpoint semantics): not
  fetched; endpoint behavior was verified only against the repo's own captured
  fixtures and run logs — **unverified external comparison**.
- REA is used as a local code comparison only; no REA superiority is implied where it
  has no counterpart (all pillars except P8-adjacent invariants).

## Remaining blind spots

1. `runner.ts` interior (~6,900 unread lines) — fill/answer resolution could still
   hide invalid-form "ready" paths that the two cohorts only sample.
2. No employer-side proof: mailbox not inspected; lifetime `applied: 446` is
   un-reconciled against receipts by design of this audit.
3. `aggregateSubmits: 9` provenance unknown (poller notes only); could contain
   double-counts — do not treat as submissions.
4. RAM: single snapshot only; the 01:34 watchdog `0.09 GB` sample predates this audit
   and was not reproduced.
5. `run-history.jsonl` reconciliation across handoffs (352 → 379 → 446 applied) not
   performed — cohort boundaries across Nov 17 → Dec 3 are unlinked.
6. REA `src/process/*` cited beyond lines 200-240 rests on the structured subagent
   pass (quoted lines verified where extracted); a full read was out of scope.

## Next safe single-job proof

Run T4's `--job <id>` mode once, submission-disabled (`submit:false`), against the
oldest currently-queued eligible Lever row, on the frozen 100-requisition manifest
from EIGHT-PILLAR step 4, with `AUTOAPPLY_DISABLE_HITL_POPUP=1` and the captcha agent
off. Expected: attempt completes to review with every required answer retained,
`attemptId` stable across restart, zero outbound POSTs (verified via
`submit-receipt` interceptor log), and one appended `selection-accounting.jsonl` line
naming every exclusion that applied before selection. Only after T1+T2 land should
the same proof run once in live mode with history preserved — that single dispatch is
the smallest experiment that can move the headline number from 0 review-ready per
evaluated cohort to a measured, receipt-auditable 1.

*End of report. Generated 2026-12-06 ~02:50 IST. All ledger counts are snapshots;
the live loop continued running throughout and was not modified.*

## Audit update — 2026-12-06 02:56 IST (post-audit changes incorporated)

**Provenance delta.** Primary HEAD advanced 69d9260 → fbc8d370b635561c567cc4c77f2fe81133d375c4 (02:27:56 IST) via three commits, all on the HITL popup path; dirty paths unchanged from the audit snapshot. src/autoapply/hitl-popup.ts mtime 02:27:50, runner.ts 02:24:39.

| Commit | Change | Cited effect |
|---|---|---|
| 0743086 02:19 | resume attach in popup (hitl-popup.ts +25, runner.ts +2) | hitl-popup.ts:24 new resumePath param; :96-102 real setInputFiles attachment — JS value setters cannot set file inputs, so the prefilled popup previously went out WITHOUT a resume and Lever bounced it before the grid rendered; :125-133 submit gated on a verifiably attached resume (skip: would submit without resume) |
| 1e7efad 02:24 | resume path source fix (runner.ts 1 line) | runner.ts:7214 and :7917 pass options.profile?.documents?.resume — activeResumePath was out of scope at the call site |
| fbc8d37 02:27 | popup death logging (hitl-popup.ts +6) | hitl-popup.ts:71-76 — logs page crash (renderer gone, likely OOM under RAM pressure), page close, browser disconnected; answers the 02:45 IST engagement where captcha-agent.log rounds 4-8 all read no-window-matching after the popup vanished mid-solve |

No earlier verdict changes: the three commits touch only the HITL popup path (section 6, verified clean at the audited HEAD and still clean); the TDZ fix note is unaffected (6f0a7f7 predates the audited HEAD).

**New gate cohort — 02:33:55 IST** (out/prove-100-report.json, live): 6 evaluated, 6 replaced, 0 ready, 0 receipts; breezy 5 jobs 64/68 fields (same rows as the 02:07 cohort), lever 1 job 0/0; buckets TIMEOUT_OR_STALL:1, OTHER:paused_for_review:5; verdict FAIL → exit 1. Third consecutive cohort with zero review-ready and zero dispatches; pool visibly exhausting (still no Greenhouse/Ashby rows). out/gate-exits.log records GATE_EXIT 1 at eight timestamps (Dec 5 20:56 → Dec 6 02:33) — these are the designed verdict exits (prove-100-jobs.ts:965 process.exit(passed?0:1)), distinct from the pre-clamp-fix crash loop in HANDOFF; the watchdog relaunches on zero-process + 3-min-stale gate (watchdog.ps1:12-25), so FAIL exits are also the current restart mechanism.

**Drain 02:41:** pass-2-drain7.log instant exit — [DRAIN] 0 pending — the struck ledger is fully dispositioned; handhold supply exhausted until the gate strikes new rows (consistent with the poller 02:01 note: all then-struck session dirs already had outcomes).

**New minor defect found:** out/active-handhold-state.json now begins with a UTF-8 BOM (PowerShell Set-Content writer) and fails naive JSON.parse — verified: node threw SyntaxError: Unexpected token on read at 02:52 IST. handhold-job.ts:200-201 already strips a BOM for its entry files; state-file readers in Node need the same tolerance, or the writer should emit UTF-8 without BOM. Add to T6 scope or as a one-line fix; no verdict impact.

**Command outcomes added (02:45-02:56 IST):** new prove-100-report.json metrics read (above); gate-exits.log tail (8 exits); captcha-agent.log tail (window-lost rounds); BOM repro on active-handhold-state.json; drain instant-exit log read.

*Update ends. Next safe single-job proof (last section) unchanged.*

## Follow-up evidence qualification

The receipt-cleanup ordering is confirmed in source at fbc8d37. The Bjak example above illustrates a reselected requisition. Without same-attempt evidence linking its reselection to a failed database write, the specific cause and any duplicate employer submission remain unproven. The subsequent five-row sample and its unchanged-Next regression case are recorded in the [delivery tickets](EIGHT-PILLAR-DELIVERY-20261206.md#post-audit-triage-at-fbc8d37). The earlier timestamped cohorts remain separate.
