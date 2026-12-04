# TWO-PASS PLAN — copy this into the next chat session

You are working on D:\Jobscraper-next, branch fix/job-filling-autopsy-20261204.
Machine is dedicated to Cline: no other user work. Open ALL lanes when running
the gate. Run the long commands in the background, never poll; read the log
once at the end. Code, comments, commits stay normal prose.

## State of the tree (committed/edited before this plan)

Fix round 1 is APPLIED and typechecked (uncommitted working tree + edits):
1. **CONVERGENCE-02 (runner.ts fillFrame)**: ONE `evaluateAll` per fill
   iteration — `annotateQuestionClusters` inlined into the field map (lifted
   verbatim from distiller.ts); scan reuse when the last iteration touched no
   field (`report.fieldsFilled` unchanged ⇒ reuse cached snapshot); static-set
   convergence after 3 consecutive no-fill iterations with an unchanged sorted
   stableKey set. Kills the 180s STEP_TIMEOUT_EXCEEDED deaths on 25-58-field
   single-page forms (supplyhouse, Coinbase, GitLab, capco...).
2. **Receipts (submit-receipt.ts + runner.ts)**: Ashby GraphQL verified only on
   the `createApplication` mutation result with an application id (`errors: []`
   no longer false-rejects, non-submission mutations no longer false-accept);
   Greenhouse `/applications` POST body read for `application_submission`;
   20s post-submit budget when `report.submission.requests.length > 0`
   (was 12s), 25s multi-step unchanged.
3. **Captcha-HITL (prove-100-jobs.ts)**: `AUTOAPPLY_DISABLE_HITL_POPUP=1` set
   ONLY in dry-run; live mode lets `runOnDemandHumanPopup` handle submit-time
   visual grids so filled forms reach receipt instead of replacement.
4. **Answers (answers.ts)**: Lever `select-one|cards[...][fieldN]` referral
   source mapping grounded from qaBank "How did you hear about this job?" +
   referralSources (never invent; vocab-guarded); EEO family prompts
   (gender/sex/race/ethnicity/hispanic/veteran/disability) resolve from
   profile.eeo EXACT option match; prefer-not/decline fills; custom essays with
   no options park (`needs_human_input`) — DoorDash style, never composed.
5. **Gate hygiene (prove-100-jobs.ts)**: candidates deduped by
   `canonicalEmployerKey` within one gate run (was polluted by particle41llc x8,
   Zimperium x7, Safe Security x5, Bjak x6); mailbox+vault live wiring kept.
6. **Lanes + gap ledger (prove-100-jobs.ts)**: `--lanes=N` (RAM-aware default
   `min(4, floor(freeGB/0.7))`); every failed/needs_review action appended to
   `out/pass-1-gaps.jsonl` (the pass-2 fix list source).

Verification so far: `npx tsc -p tsconfig.typecheck.json --noEmit` CLEAN;
`npm run lint:invariants` PASS (NO_SILENT_CATCH 395 <= 398); `npm run test:fast`
16.6s wall (<20s) with ONE pre-existing failure (grounded-model.test.ts:47
"rate-limited providers..." — verified identical on HEAD with our changes
stashed); answers.test.ts 21 pass / 4 fail where the same 4 fail identically on
baseline (both pre-existing, caused by commit 64ad7c9 compensation rules vs old
unit assertions).

## PASS 1 (live, open lanes, handhold to submission, note gaps)

Command (run detached, output to out/pass-1-live.log):

    npx tsx scripts/prove-100-jobs.ts --target=100 --mode=live --lanes=4

Rules:
- EVERY eligible job is filled AND submitted. Handhold = HITL popups stay ON
  (live mode), post-submit healers run, receipt wait is 20s when dispatched.
- ONLY exceptions: captcha-deferred (`captcha_deferred:visual_grid_unsolved`
  etc.), job_closed, host-quarantined — those are "replaced", not pass-2 work.
- If a submission was attempted but no receipt observed, record it: it goes to
  the pass-2 list as receipt/validation work, NOT silently by.
- GAPS: out/pass-1-gaps.jsonl accumulates every failed/needs_review action;
  out/prove-100-report.json/.md record scorecards every 5 eligibles.
- 100 distinct employers are guaranteed by the canonicalKey dedupe; if the live
  pool is < 100 distinct employers the gate exits — note it and rerun the sweep
  with a relaxed target after re-verifying stale rows.

## PASS 2 (after pass 1 finishes)

1. Mine out/pass-1-gaps.jsonl + out/prove-100-report.json failed list +
   state/autoapply/portal-review/semantic-memory.json (logUnknownFieldForLearning
   ledger) into docs/GAPS-PASS-1-20261204.md: exact question texts, ATS,
   company, error, reason. Group by bucket.
2. Fix every gap group IN the hot path (runner.ts / answers.ts / classifier.ts /
   widgets.ts / submit-receipt.ts). Never add helpers that are not wired into
   the live hot path. Never fabricate: JEE ranks, holding offers, USD salaries,
   personal essays not grounded in candidate.json stay parked (human-gap
   bucket).
3. Add regression unit tests for each new rule (answers.test.ts pattern).
4. Verify: `npx tsc -p tsconfig.typecheck.json --noEmit` clean;
   `npm run test:fast` < 20s (the 2 pre-existing failure groups may stay only if
   unchanged from baseline); `npm run lint:invariants` NO_SILENT_CATCH <= 398.
5. Re-run pass 1 command. Acceptance: kills=0, meanSecondsPerField <= 3.5,
   receiptVerifiedRate >= 70%, ambiguousDispatchRate <= 3%, and every gap noted
   in pass 1 that is not captcha/job_closed is either filled or explicitly
   parked with a grounded reason.
6. Commit per fix group (normal prose), then `git fetch origin && git merge
   origin/main` before push (hourly bot commits to main).