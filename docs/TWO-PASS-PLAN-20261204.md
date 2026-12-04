# TWO-PASS PROMPT v4 — copy into the next chat session

**ONE LINE:** Work on D:\Jobscraper-next (branch fix/job-filling-autopsy-20261204): PASS 1 = keep the live gate filling real jobs at max lanes and handhold every struck job to submission (captcha / job_closed / anti-bot-console-code = sanctioned parks), recording every gap; PASS 2 = fix all recorded gaps in the hot path with regression tests, verify (tsc / test:fast<20s / lint:invariants<=398), re-run to acceptance; then scale to 1000 submitted via --target=N batches, repeating fix->re-run on whatever blocks.

## STATE
- 4 distinct SUBMITTED: Bjak 17/17, Smallest 6/6, Hyde 7/7 (evidence),
  energyexemplarllc 10/10 (FIRST Greenhouse — typeahead fix worked).
- Gate RUN H live with GATE-ROUTING-01 (skips drain-owned rows; log line
  `skip N drain-owned rows`, fresh rows only, 582 candidates). Drain cycles
  (out/pass-2-drain2.log, AUTOAPPLY_MAILBOX_OFF=1, DRAIN_MAX=14).
- Runner logs IST; OS clock UTC. Liveness = `(Get-Item log).LastWriteTime`,
  not log text. Lanes may sit quiet 1-2 min mid-fill — not a stall.
- Ledgers: out/pass-1-struck.jsonl, out/pass-1-gaps.jsonl,
  out/pass-1-handheld.jsonl, sessions out/prove-100-sessions/<jobid>/.
- Docs: PASS-1-RUN-NOTES.md (Findings 1-15), PASS-2-FIX-LIST-20261204.md
  (statuses: P1 submit-hang RESOLVED via 428-defer; P0 lever-cards landed
  Batch A needs live confirm; P0 GH page-state divergence OPEN; P1 receipts
  OPEN).
## LANDED FIXES (keep; latest commits d722583 batchA, 31e6f87 batchB-428, d785350 routing)
- CONVERGENCE-02 single-scan fill; SUBMIT-RECEIPT-02/03 receipt + OTP bounds;
  STEP-BREAKER-06 budget env (live 120s+6s/field cap720s, FIELD_DEADLINE_MS=20000);
  ~15 grounded answer rules (EEO, why-excel, compensation variants, ADA,
  language-years option-aware, concurrency, city,country, cards-referral);
  REACT-SELECT-02 value-guarded Enter-heal; typed typeahead 2500ms wait +
  page-scope retry + plain-fill gated fallback; console-code prompts ->
  isHumanOnlyPrompt; SUBMIT-CAPTURE diagnostics; lever-cards sibling-label
  extraction (Batch A, P0); recaptcha-enterprise-428 immediate defer
  (Batch B, Finding 14, commit 31e6f87); GATE-ROUTING-01 skip drain-owned
  rows (d785350); handhold/drain tooling (file entries, mailbox-off knob,
## REMAINING BLOCKERS (PASS-2, ranked; evidence in PASS-1-RUN-NOTES.md)
- P0 Greenhouse embed page-state divergence: filled question_* inputs stay
  aria-invalid; pre-submit bounce (submissionAttempted=false); sonicwall 20/20
  x4 zero dispatch, schrdinger 16/16 same. Fix path: reproduce ONE live GH
  form with pageerror+console+stage timestamps; skip stale aria-invalid when
  input.value holds the expected value; verify React adopts values.
- P1 lever cards: Batch A fix landed — confirm on the next NON-captcha lever
  lane that cards get actions (watch [[lane N]] result lines; previously
  HighLevel/CLO/Hevo/Wing class). If cards STILL skip, use the LEVER-CARDS-01
  diagnostic lines.
- P1 receipts flaky per attempt (Bjak/D small alternating): extend Ashby
## OPERATING LOOPS + LESSONS (follow them)
- ENGINE FIRST: the gate IS the product; never stop it for side quests;
  restart ONLY after a fix batch, then let it run hours untouched.
- EVENT-DRIVEN, not poll-spam: act on new result lines, new struck entries,
  lane deaths, SUBMIT-CAPTURE lines, drain markers.
- HANDHOLD = tooling: keep drain-handholds cycling (DRAIN_MAX=14,
  AUTOAPPLY_MAILBOX_OFF=1); per-handhold only jobs needing a grounded answer:
  probe the URL for the exact question, add scoped EMPLOYER_SCOPED answer
  (never fabricate), rerun once, park with evidence if still stuck.
- Ledger discipline: every decision writes HANDHELD-OUTCOME.json + ledger row
  (drain records HANDHELD_SUBMITTED / PARKED_* since d785350).
- GATE-ROUTING-01: struck rows are drain-owned; do NOT re-enable re-evaluation.
- RELAUNCH RULE (cost 2 dead gates): a tool call that Start-Process-es the
  gate/drain MUST return within seconds — NEVER Start-Sleep > ~10s after it in
  the same call (harness kills the call's job tree at timeout, taking the
  detached child). Launch, print, return; check next call.
- RAM floor 1.3GB: kill strays (dead drains, stale probes, old tsx/tsc,
## PASS-1 / PASS-2 CYCLE + THE 1000 TARGET
PASS 1 (now): gate at max lanes + handhold queue to submission; only captcha /
job_closed / anti-bot-console-code park. Every park = a gap line.
PASS 2 (after each run): fix ALL gaps in the hot path (ranked list doc), add
regression tests, verify tsc / test:fast<20s (quiet window — 3-lane load makes
it 44s) / lint:invariants<=398, restart gate, handhold again. Acceptance for
100: kills=0, meanSecondsPerField<=3.5, receiptVerifiedRate>=70%,
ambiguousDispatchRate<=3%, every gap filled or explicitly parked.
SCALE TO 1000: gate takes --target=N (pool ~580 fresh rows; pre-sweep cap
1200; bump sweepBatchLiveness sample if needed). After 100-acceptance run
--target=1000 in batches (5x200, crash-safe report flushes every 5); keep
P2-fixing each batch's gaps — parks convert, not accumulate. Report exact
scorecard numbers per batch from out/prove-100-report.md.
VERIFICATION: npx tsc -p tsconfig.typecheck.json --noEmit; npm run test:fast
(<20s); npm run lint:invariants (NO_SILENT_CATCH <= 398). Commit per fix
batch; git fetch origin && git merge origin/main before push (hourly bot).
  orphaned gates) — verify by process CreationDate vs commit time (a running
  process older than the code commit is the OLD code!). tsc under load 2-5min:
  run detached, read log once, never kill mid-run.
- COMMAND HABITS: PowerShell; entries via files (`out/<x>-entry.json`), never
  inline JSON (cmd quote mangling); rebuild entries from HANDHOLD-ME.json
  after ledger resets; filter companies by parsed `.company -eq` ("Hyde" is
  also in "Hyderabad").
- NEVER fabricate: JEE ranks, holding offers, USD salary numbers, personal
  essays without profile grounding => park with exact question text.
  matcher (data.application/result nested shapes) + GH board-URL POST 2xx +
  form-unmount receipt. rzr = recaptcha-enterprise exception (defer).
- Recheck psg/prodigal: next death must show SUBMIT-CAPTURE recaptcha/428
  (Batch B defers instantly; if a non-428 hang reappears, capture wins).
  HANDHELD_SUBMITTED ledger rows).