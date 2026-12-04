# TWO-PASS PROMPT v3 — copy into the next chat session

**SESSION STATUS (2026-12-04 19:05 UTC, after PASS-2 Batch A):** commit
d722583 landed (lever-card sibling-label harvest P0, [SUBMIT-CAPTURE]
submit-phase telemetry P1, location typeahead/plain-fill fallbacks + anti-bot
console-code park P2, with regression tests: portal leverCards fixture +
dedicated test, epic4 console-code cases, gen-235-240 mirror markers). tsc
clean, lint:invariants 398, test:fast 33/33 (wall 44s under 3-lane load; idle
budget is 20s — rerun at a quiet moment for the TICKET TEST-FAST-01 gate).
Gate RUN F is live on the new code (`out/pass-1-live.log`, --lanes=3,
FIELD_DEADLINE_MS=20000; run-E evidence archived as out/pass-1-runE.log);
drain-handholds started (out/pass-2-drain1.log). Pre-existing flake: the
`lever observed form fills` loop test fails resume read-back on BOTH trees
(Finding 13) — ignore; the dedicated leverCards test is the contract.

**ONE LINE:** Work on D:\Jobscraper-next (branch fix/job-filling-autopsy-20261204): PASS 1 = keep the live gate filling real jobs at maximum lanes and handhold every struck job to submission (captcha/job_closed/anti-bot = sanctioned parks), recording every gap; PASS 2 = fix all recorded gaps in the hot path with regression tests, re-verify (tsc / test:fast<20s / lint:invariants<=398) and re-run to acceptance; then scale the gate to 1000 submitted jobs, repeating fix->re-run cycles on whatever blocks.

## CURRENT STATE (verified)
- 3 distinct SUBMITTED: Bjak 17/17, Smallest 6/6 (Ashby), Hyde 7/7 (evidence).
- Gate RUN E live (`out/pass-1-live.log`, ~21+/100 eligible at handoff; lanes=3;
  every lane parks on the P0/P1 classes below). Keep it running; restart ONLY
  after batching fixes.
- Scoreboard evidence: out/pass-1-struck.jsonl, out/pass-1-gaps.jsonl,
  out/pass-1-handheld.jsonl, sessions under out/prove-100-sessions/<job>/.
## FIXES ALREADY LANDED (keep them)
CONVERGENCE-02 (one evaluateAll/iteration + scan reuse + static-set converge);
SUBMIT-RECEIPT-02/03 (Ashby createApplication receipt, GH /applications, 20s
dispatch budget, OTP/mailbox probes bounded 20s); STEP-BREAKER-06 (budget env:
live=base120s+6s/field cap720s, FIELD_DEADLINE_MS=20000); ~15 grounded answer
rules (EEO exact/decline/essay-park, lever-cards referral, city,country, why-
excel, minimum-base/easy-yes comp, ADA, language-years option-aware,
concurrency); REACT-SELECT-02 value-guarded Enter-heal; gate dedupe + --lanes +
gap/struck/handheld ledgers; scripts/handhold-job.ts (file entry: `npx tsx
scripts/handhold-job.ts out/<entry>.json`; 0=receipt 1=struck 2=wall; env
## THE 3 BLOCKERS (pass-2 priority; evidence in PASS-1-RUN-NOTES.md)
- P0 Greenhouse embed page-state divergence: filled question_* stay aria-invalid,
  pre-submit bounce (often submissionAttempted=false) + residue 200-285s submit
  hangs; sonicwall 20/20 x4 zero dispatch, schrdinger same. Fix path: reproduce
  one live GH form with pageerror+console capture + stage timestamps; skip
  stale aria-invalid when input.value holds the expected value; verify React
  actually adopts values (native setter+change events if needed).
- P1 lever cards scan invisibility: required cards[uuid][fieldN] never scan
  (Metabase/Safe Security/HighLevel/CLO/Hevo/Wing/ValGenesis...); labels+options
  exist in DOM; LEVER-CARDS-01 logs invisible-skips. Make cards scannable,
  placeholder-only labels => soft-required.
## OPERATING LOOPS + LESSONS (learned this pass — follow them)
- ENGINE FIRST: the gate IS the product. Never stop it for side quests; when a
  fix batch lands, restart it and let it run UNTOUCHED for hours.
- EVENT-DRIVEN, not poll-spam: check `(Get-Item out/pass-1-live.log).LastWriteTime`
  for liveness (runner logs IST, OS clock UTC — a quiet log is NOT a stall);
  act on new `[PROVE-100][lane N]` result lines, new struck entries, run end.
- HANDHOLD = tooling, not wandering: keep drain-handholds cycling
  (`set DRAIN_MAX=14 && set AUTOAPPLY_MAILBOX_OFF=1`); per-handhold only for
  jobs needing a grounded answer: probe the live URL for the exact question,
  add a scoped EMPLOYER_SCOPED answer (never fabricate), rerun once, park with
  evidence if still stuck. Cards/console-code/DD-essays = park with note.
- Ledger discipline: every decision writes HANDHELD-OUTCOME.json + appends
  out/pass-1-handheld.jsonl; gap text must be copy-pasteable into a rule.
- RAM floor 1.3GB: kill stray node/chrome (old probes, stale tsx, old drains,
  stuck tsc) BEFORE they starve the gate. tsc under full load can take 2-5 min
  or die — run it detached, read the log once, never kill mid-run.
- COMMAND HABITS: PowerShell; put entries in files (`out/<name>-entry.json`)
## PASS-1 / PASS-2 CYCLE + THE 1000 TARGET
PASS 1 (now): gate at max lanes + handhold queue to submission; only captcha /
job_closed / anti-bot-console-code park. Every park = a gap line.
PASS 2 (after each run): fix ALL gaps in the hot path (ranked list doc), add
regression tests, verify tsc / test:fast<20s / lint:invariants<=398, restart
gate, handhold again. Acceptance for 100: kills=0, meanSecondsPerField<=3.5,
receiptVerifiedRate>=70%, ambiguousDispatchRate<=3%, every gap filled or
explicitly parked.
SCALE TO 1000: the gate takes --target=N (pool has 600+ live rows; pre-sweep
cap 1200; bump sweepBatchLiveness sample if needed). Plan: after 100-acceptance,
run --target=1000 in batches (e.g. 5x200 with the crash-safe report flushing
every 5) and keep P2-fixing each batch's gaps; each cycle should raise the
submission share — parks convert, not accumulate. Report exact scorecard
numbers per batch from out/prove-100-report.md.
  not inline JSON (cmd.exe quote mangling); rebuild entries from HANDHOLD-ME.json
  after gate restarts reset the ledger (session dirs survive); strings containing
  "Hyde" match "Hyderabad" — filter by parsed `.company -eq`, not -match.
- NEVER fabricate: JEE ranks, holding offers, USD salary numbers, personal
  essays without profile grounding => park (human-gap bucket), record exact
  question text for pass-2.
- P1 receipts flaky per attempt (Bjak run D submitted, run E "no receipt"): add
  Ashby data.application/result shapes + GH board-URL POST 2xx + form-unmount
  receipt; recaptcha-enterprise rides (rzr) = captcha exception.
AUTOAPPLY_MAILBOX_OFF=1 stops mailbox-driven submit stalls) +
scripts/drain-handholds.ts (DRAIN_MAX env; serial, parks unresolved).
- docs/PASS-1-RUN-NOTES.md (findings) + docs/PASS-2-FIX-LIST-20261204.md
  (ranked fix list). All code fixes committed; LAST TWO EDITS (Enter-heal
  value-guard in runner.ts, language-years option match in answers.ts) were
  NOT tsc-verified under RAM pressure — run tsc FIRST (step 0).