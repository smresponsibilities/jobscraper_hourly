# Next-fixes ledger — 2026-12-04 (live 100-job submission run, dry-run 100-job run)

Captured from `out/prove-100.log` (dry-run, 100/100) and `out/prove-100-live.log` (live).
Every entry is evidence-quoted so the fix can be checked against the exact failure.

## 1. Step-budget kills on giant single-page forms (18 in dry-run, escalating in live)
All `[CIRCUIT_BREAK:STEP_TIMEOUT_EXCEEDED] Step 1 exceeded 180000ms` at 25–58 discovered fields:
`supplyhouse 58`, `Coinbase 52` (x2), `Lingaro 47`, `IMC Trading 45`, `mediabrands 39`,
`ConnectWise 35` (x2), `capco 42/35/30`, `GitLab 36/29/25` (x6 total), `Elastic 29`,
`Ivanti 29`, `Convera 25`, `DoorDash India 28`.
Cause: fill loop re-scans all fields every iteration; dynamic/conditional sections keep
mounting so the pass never converges inside 90s+4s/field (capped 180s).
Applied mid-session: CONVERGENCE-01 pass cap (`2*maxFieldsSeen+40` iterations) — insufficient
alone because each iteration costs 2–4s of full-page scans.
**To add:** merge annotate + field scan into ONE evaluateAll per iteration; reuse the cached
scan when nothing changed; treat a form as converged when no field set change for 3 passes.

## 2. Submit-phase receipt waits burn the whole job budget
`prodigal timed out after 251453ms (submission:submitting)`, `rzr 215845ms`, `Velaura 222336ms`,
`Smallest 6/6 Submit clicked but no receipt observed`, `DeepIntent 11/11 Submit clicked; validation
or client error observed`.
**To add:** watch Ashby GraphQL `applyToJob` mutation + Greenhouse `/applications` POST body
(our submit-receipt interceptor matches, but the winning network calls differ — add
`/api/non-user-graphql` result field checks for `createApplication`); raise single-page
post-submit receipt budget from 12s to 20s only when a submit request was actually dispatched.

## 3. Submit-time visual CAPTCHAs on previously-clean forms
`Trackmind`, `Incorta`, `Hevo Data`, `Merkle Science`, `Velaura`, `Neuron 7` —
`captcha_deferred:visual_grid_unsolved` at submit in live mode (dry-run never reached submit).
**To add:** HITL popup (currently disabled in gate env) or a solver capable of visual grids;
otherwise report "reach-review" jobs that die at captcha as a separate bucket (they are
stringent and fully filled).

## 4. Required open TEXTAREA / essay prompts parking validation (the "fill" asks)
Evidence: `Metabase 2/4`, `CLO 8/8`, `Beghou 6/15` `TEXTAREA ... Please fill out this field`;
`Bjak 16/16 & 24/24` (ownership essay, `[SEMANTIC-MEMORY] action=pruned` for
"Briefly describe one mobile feature you personally built..."); `Hyde 6/7`, `Inallmedia 13/24`,
`Merkle/Beghou/Lingaro` custom textareas; `ValGenesis 13/14` referral select; `DoorDash` gender/race essays.
Applied mid-session: grounded compensation/CTC fill (answers.ts) + portfolio-ownership essay
prompts routed to `composePortfolioProjectNarrative`/`composeGroundedNarrative`.
**To add:** referral-source select option mapping on Lever `cards[...][fieldN] select` groups;
Ashby "why/ownership" essay already covered by the new branch — verify on next pass.

## 5. Truthful-negatives coverage (grounded, no fabrication)
`Ivanti "would you require visa sponsorship"` 54s stall; `NK Securities JEE mains/advanced rank`
(20/23, 22/24) — no local fact exists; must stay parked unless candidate adds the fact.
**Do not** fabricate; keep as human-gap bucket.

## 6. Candidate-pool quality for the gate
Dry-run pool had heavy repetition (particle41llc x8, Zimperium x7, Safe Security x5, Bjak x6).
**To add:** dedupe by canonicalKey per gate run (one requisition per company per shift).

## Baseline numbers this ledger refers to
- Dry-run 100: kills=18, fill rate 87.2%, ready 30/100, fab=0, llm=120.
- Live 100: in progress (`out/prove-100-live.log`).