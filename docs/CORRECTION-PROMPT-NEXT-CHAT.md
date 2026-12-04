# CORRECTION PROMPT — copy this into the next chat session

You are working on D:\Jobscraper-next. Fix the autoapply runner hot path per the
evidence below. Do not invent helpers that are not wired into the live hot path.
Code, comments and commits stay normal prose. Run `npm run test:fast` (must stay
< 20s), `npx tsc -p tsconfig.typecheck.json --noEmit`, then
`npm run lint:invariants` (NO_SILENT_CATCH must stay <= 398) before finishing.

## Fix 1 — ONE scan per fill iteration (kills the 180s step-cap deaths)
Evidence (out/prove-100.log dry-run 100/100 + out/prove-100-live.log):
every `[CIRCUIT_BREAK:STEP_TIMEOUT_EXCEEDED] Step 1 exceeded 180000ms` is a
25–58-field single-page form: supplyhouse 58, Coinbase 52 (x2), Lingaro 47,
IMC Trading 45, mediabrands 39, ConnectWise 35 (x2), capco 42/35/30, GitLab 36
(x6 total), Elastic 29, Ivanti 29, Convera 25, DoorDash India 28.
Cause: `fillFrame()` in src/autoapply/runner.ts runs TWO full
`evaluateAll(INPUTS)` passes per iteration (annotateQuestionClusters + field
map) and dynamic/conditional sections keep mounting, so the pass never
converges inside 90s + 4s*fieldsFound (cap 180s).
Required change:
1. Merge annotate + field-map into ONE `evaluateAll` per iteration
   (annotate inside the map function, one round trip).
2. Reuse the previous scan when no field was touched in the last iteration
   (cache `fields`, re-map only).
3. Converge when the sorted stableKey set is unchanged for 3 consecutive
   iterations with zero new fills (static-set convergence).
Acceptance: the 18 dry-run kill rows re-run to `paused_for_review` or
`submitted`, never STEP_TIMEOUT_EXCEEDED; mean seconds/field <= 3.5.

## Fix 2 — Post-submit receipts (stops submission-timeout loses)
Evidence: `prodigal timed out after 251453ms (submission:submitting)`,
`rzr 215845ms`, `Velaura 222336ms`, `psg 220602ms`, `Smallest 6/6 Submit
clicked but no receipt observed`, `DeepIntent 11/11 Submit clicked; validation
or client error observed`.
Required change in src/autoapply/guardrails/submit-receipt.ts + runner wiring:
1. Ashby: match `POST /api/non-user-graphql` mutation result `createApplication`
   (applicationId present) as verified receipt — today only body-without-errors
   counts and the winning call shape is missed.
2. Greenhouse: read the `/applications` POST response body for the
   `application_submission` / redirect to `/confirmation`.
3. Grant 20s (not 12s) post-submit receipt budget when a submit request was
   actually dispatched (`report.submission.requests.length > 0`).
Acceptance: live gate criterion 6 `receiptVerifiedRate >= 70%` and
`ambiguousDispatchRate <= 3%` in `--mode=live`.

## Fix 3 — Submit-time visual captchas
Evidence: Trackmind, Incorta, Hevo Data, Merkle Science, Velaura, Neuron 7,
Zimperium x2 `captcha_deferred:visual_grid_unsolved` in live mode (submit
stage) — all were fully filled in dry-run.
Required change: in scripts/prove-100-jobs.ts do NOT set
AUTOAPPLY_DISABLE_HITL_POPUP=1 in live mode; let `runOnDemandHumanPopup`
(already in runner) handle submit-time visual grids so filled forms reach
receipt instead of replacement. In dry-run keep it disabled.

## Fix 4 — Answer gaps that park validation (fill, never fabricate)
Evidence: `TEXTAREA ... Please fill out this field` on Metabase 2/4, CLO 8/8,
Beghou 6/15, Hyde 6/7, Inallmedia 13/24; Bjak 16/16 + 24/24 ownership essay
(`[SEMANTIC-MEMORY] action=pruned`, "Briefly describe one mobile feature you
personally built..."); `ValGenesis 13/14` referral select; DoorDash gender/race
essays; Wing Assistant 8/26.
Already applied (commit 64ad7c9): grounded compensation/CTC textareas +
portfolio-ownership essay routing in src/autoapply/answers.ts (isPortfolioOwnershipPrompt
-> composePortfolioProjectNarrative/composeGroundedNarrative).
Still to add:
1. Lever `select-one|cards[...][fieldN]` referral-source option mapping
   (ground from qaBank "How did you hear about this job?" + referralSources).
2. Gender/race/ethnicity prompts -> profile.eeo.gender / raceOrEthnicity exact
   option match (DoorDash custom essays when options absent: park, do not invent).
3. Verify the new essay/compensation rules actually fill on a replay of the
   Metabase/Beghou/Bjak fixtures before the next live run.
Never fabricate: JEE ranks, holding offers, USD salaries, personal essays not
grounded in candidate.json stay parked (human-gap bucket).

## Fix 5 — Gate hygiene
1. Dedupe candidates by canonicalKey within one gate run (particle41llc x8,
   Zimperium x7, Safe Security x5, Bjak x6 polluted the cohort).
2. Keep `--mode=live` mailbox+vault wiring (mailboxFromEnvironment +
   CredentialVault) added in commit bf65bdd.

## Verification sequence (finish order)
1. `npx tsc -p tsconfig.typecheck.json --noEmit` clean.
2. `npm run test:fast` < 20s.
3. `npm run lint:invariants` NO_SILENT_CATCH <= 398.
4. Smoke 10: `npx tsx scripts/prove-100-jobs.ts --target=10 --mode=dry-run
   --ats=greenhouse,lever,ashby` — criterion 4 must be kills=0 and
   meanSecondsPerField <= 3.5.
5. Full 100 dry-run `--target=100 --mode=dry-run`, then live
   `--target=100 --mode=live`; report exact out/prove-100-report.md scorecards.

Context: branch fix/job-filling-autopsy-20261204, all previous work committed;
live 100-job run in progress during this writing (out/prove-100-live.log).