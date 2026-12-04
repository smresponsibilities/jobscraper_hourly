# TWO-PASS PLAN v2 — copy into the next chat session

You are working on D:\Jobscraper-next, branch fix/job-filling-autopsy-20261204
(latest commit contains ALL pass-1 code fixes; tree may have uncommitted
changes from the final minutes — run `git status` first). Machine is dedicated
to the autoapply pass: NO other work. Keep the live gate running at all times.
Code/comments/commits stay normal prose.

## WHY THIS PASS IS RUNNING
The prove-100 gate (`scripts/prove-100-jobs.ts --mode=live`) fills real jobs
from queue.sqlite through the REAL runner and submits them (mailbox+vault
wired, HITL popups allowed). Pass 1 = fill+submit everything, record gaps.
Pass 2 = fix the recorded gaps, re-run to acceptance.
## CURRENT SCOREBOARD (verified, cumulative)
- **Distinct jobs SUBMITTED**: 3 — Bjak 17/17 (Ashby), Smallest 6/6 (Ashby),
  Hyde 7/7 (submitted-on-evidence; previous-submit guard fires on rerun).
- **Gate run E** (restarted ~12:37 with all fixes below): 20-25/100 eligible at
  handoff; every lane parks on ONE of the known last-mile classes below.
- Captcha/job_closed replacements are sanctioned exceptions (user rule).
- Struck jobs persist in `out/prove-100-struck.jsonl` + sessions under
  `out/prove-100-sessions/<jobid>/` (HANDHOLD-ME.json + HANDHELD-OUTCOME.json).
- Gap evidence: `out/pass-1-gaps.jsonl`, `docs/PASS-1-RUN-NOTES.md`,
  `docs/PASS-2-FIX-LIST-20261204.md`.
## FIXES ALREADY LANDED THIS PASS (all typechecked at the time; re-verify)
1. CONVERGENCE-02: one evaluateAll per fill iteration (annotate inlined),
   scan reuse on no-touch iterations, 3-iteration static-set convergence.
2. SUBMIT-RECEIPT-02/03: Ashby createApplication+applicationId receipt; GH
   /applications body; 20s budget when dispatched; OTP/mailbox probes bounded
   (withFieldDeadline 20s at all 3 call sites).
3. STEP-BREAKER-06: budget env knobs — live gate = base 120s + 6s/field, cap
   720s; handhold adds FIELD_DEADLINE_MS=20000.
4. Answers: EEO exact/decline + essay-park; lever-cards referral mapping;
   city,country composite; why-excel grounded (summary->composer->profile
   facts); minimum-base/easy-yes compensation; ADA essential-functions;
   language-years from skillYears (option-aware); concurrency-production;
   DoorDash essays park.
5. REACT-SELECT-02: post-fill Enter-heal for greenhouse combos, guarded to NOT
   overwrite correct values (ArrowDown+Enter only when value differs).
## THE REMAINING BLOCKERS (pass-2 priorities, with evidence)
### P0 — Greenhouse embed page-state divergence (blocks ALL GH submits)
Filled custom inputs (question_*) stay `aria-invalid` in the page; submit-time
scan sees 5-8 "invalid"-but-filled controls; often submissionAttempted=false;
some 200-285s submission:submitting hangs remain even after OTP bounding
(psg, prodigal, Acurus). Sonicwall ran 4 deterministic rounds at 20/20 with
zero dispatch; schrdinger same class. Next: reproduce in ONE live GH form with
`page.on('pageerror')` + console-error capture + per-stage timestamps around
click->heal->submit; determine whether values never enter React state (native
setter+events?) or stale aria-invalid should be ignored when `input.value`
is non-empty (pre-submit invalid scan: skip controls holding the expected
value).
### P1 — lever cards scan invisibility (Metabase/Safe Security/HighLevel/CLO/
Hevo/Wing/ValGenesis...)
Required cards[uuid][fieldN] never reach resolution; submit healer logs them.
Labels+options exist in DOM. Diagnostic LEVER-CARDS-01 logs invisible-skips.
Fix annotate/filters so cards controls scan with labels; placeholder-only
labels => soft-required.
### P1 — receipts flaky per-attempt (Bjak 17/17 submitted in run D but
"no receipt" in run E; Hyde/Smallest alternate)
Extend Ashby matcher (`data.application`/`result` shapes, application id in
nested objects), add GH board-URL POST 2xx + form-unmount receipt (rzr case:
recaptcha enterprise involved = exception).

## PASS-2 WORKFLOW
1. `git status` — commit leftover changes, then:
   `npx tsc -p tsconfig.typecheck.json --noEmit`,
   `npm run test:fast` (<20s; IGNORE pre-existing fails: grounded-model
   "rate-limited providers", answers.test 4 pre-existing),
   `npm run lint:invariants` (NO_SILENT_CATCH <= 398).
2. Fix P0/P1/P2 items in docs/PASS-2-FIX-LIST-20261204.md with regression
   tests (src/autoapply/answers.test.ts pattern). Never fabricate: JEE ranks,
   holding offers, USD salaries, personal essays without profile grounding
   stay parked (human-gap bucket).
3. Re-verify: tsc / test:fast / invariants, then re-run the gate:
   `npx tsx scripts/prove-100-jobs.ts --target=100 --mode=live --lanes=3`
   (background; log out/pass-1-live.log; read at end, never poll-loop).
4. Handhold struck jobs via scripts/handhold-job.ts + drain-handholds.ts;
   park cards/essays/console-code classes with evidence, never fabricate.
5. Acceptance: kills=0, meanSecondsPerField <= 3.5, receiptVerifiedRate >= 70%,
   ambiguousDispatchRate <= 3%, every pass-1 gap either filled or explicitly
   parked with a grounded reason.
6. Commit per fix group; `git fetch origin && git merge origin/main` before
   push (hourly bot commits to main).

## MACHINE NOTES
7.4GB RAM total; keep >= 1.3GB free — kill stray node/chrome (probes, drains,
stale tsx/tsc) before they stall the gate. Runner log timestamps are IST
(UTC+5:30); OS clock is UTC — a quiet log is NOT a stall; check
`(Get-Item out/pass-1-live.log).LastWriteTime` freshness instead.
Long commands: run detached (`Start-Process cmd /c ... 1> log 2>&1`), never
poll-loop; read the log once at the end.
6. prove-100: canonicalEmployerKey dedupe; --lanes (RAM-aware); gap ledger;
   struck-session keeping; tooling: `npx tsx scripts/handhold-job.ts
   out/<entry>.json` (exit 0=receipt, 1=struck again, 2=wall) and
   scripts/drain-handholds.ts (serial drain, parks unresolved). Mailbox-off
   knob AUTOAPPLY_MAILBOX_OFF=1 (mailbox flow caused submit-phase stalls;
   mailbox-off probes ended normally).