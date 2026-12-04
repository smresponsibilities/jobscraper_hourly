# PASS-3 TRIAGE — 2026-12-05 (three-pass: fix what is fixable, handhold, note, repeat)

Source of truth: run-I scorecard (out/prove-100-report.md was overwritten by run J —
run-I numbers are in v5 = docs/TWO-PASS-PLAN-20261204.md "WHERE WE ARE"), Findings
1-17 (docs/PASS-1-RUN-NOTES.md), PASS-2-FIX-LIST. Goal: shrink the three big
buckets with code BEFORE handholding, convert parks to submits, repeat.

**Corrected 2026-12-05 ~03:45 IST after run J (Batch E session).** Status per item
is inline: [DONE], [LANDING NOW], [OPEN]. Run J facts used below (report
overwritten per run; numbers from the report generated 21:42 UTC / 03:12 IST,
before run K started at 03:14 IST): 20 evaluated, 13 replaced, 7 hangs,
meanSecondsPerField 8.91, receiptVerifiedRate 100% (2/2 submits, small n),
VALIDATION_OR_UNFILLED 15, SUCCESS_OR_READY 2.

## Where we lack (ranked by strike count)
1. VALIDATION_OR_UNFILLED 75/102 (run I) — filled but bounced at submit:
   - (a) STALE aria-invalid: GH embed keeps aria-invalid=true after React adopts
     the value. FIX LANDED (Batch D, validation-healer.ts): non-empty value +
     no error element in container = not invalid, skip; selects need
     selectedIndex>0, checkboxes need checked. **Run J verdict: NOT sufficient.
     The bucket stayed at 15 and the tell failed — no sonicwall/schrdinger
     re-strikes; these were fresh rows (vyn/ashby, Cordance, Nationsbenefits,
     Numrah, quinstreet, openzeppelin, Tower, Sporty…). A stale-aria skip cannot
     fix a form whose React state was never committed.** [PARTIAL]
   - (b) React controlled inputs: Playwright fill() fires 'input' only; React
     16+ value-tracker (updateValueIfChanged in ReactDOMInput) drops the change
     when the tracker believes nothing changed, so controlled state stays empty
     while the DOM shows the value. **LANDED (Batch E, runner.ts main fill
     path): after every plain input.fill(), commit through the native setter
     with the _valueTracker reset + input/change/blur — the same block the
     humanType/security-code path already used.** This is the (a)-failed
     contingency this line named; it fired. [DONE]
   - (c) Unmapped required questions (real gaps): each HANDHOLD-FAIL names one;
     add grounded rules (Finding-16 pattern: probe live URL -> rule -> test).
     [OPEN — needs handhold cycles]
2. AMBIGUOUS_DISPATCH 18 + receiptVerifiedRate 9.1% (run I) — receipts missed:
   - Ashby matcher: **CORRECTION — the actual missed shape is not
     data.application/result first, it is the `submitApplicationFormAction`
     mutation. Run J log names it: `Submit endpoint returned SUCCESS:
     {"data":{"submitApplicationFormAction":{"applicationFormResult":
     {"__typename":"FormSubmitSuccess…"}}}}` — the old matcher only accepted
     `createApplication.applicationId`, so this receipt verified via the DOM
     guard by luck. LANDED (Batch E, submit-receipt.ts): recursive walk of
     body.data for an application id, or a FormSubmitSuccess typename under a
     submit-named key; draft-save mutations stay unverified; validationErrors
     still reject.** [DONE]
   - GH board-URL POST 2xx + form unmount = receipt: **PARTIALLY ALREADY TRUE —
     matchesAtsEndpoint matches `greenhouse.io/<tenant>/jobs/<id>` and the
     generic POST-2xx fall-through verifies it. The surviving rzr-class gap is
     not a matcher gap: those POSTs are recaptcha-enterprise-gated (428) and
     are PARKS by rule, not counts.** [CLOSED-AS-PARK-CLASS]
   - Reconciliation script exists (scripts/reconcile-ambiguous-submissions.ts)
     — run it and re-classify 428/recaptcha rows. [OPEN — this session]
3. fab=1 — one fabrication flagged in run I. **CORRECTION after investigation:
   run I's report is overwritten, so the exact row is unrecoverable; but the
   detector class is identifiable. answers.ts emits compound grounded phrasings
   — "12 LPA (12,00,000 INR)", "Yes, 12 LPA (Negotiable)", monthly =
   expectedSalary/12 = 100000 (profile stores 1200000; "100000" is NOT a
   substring of "1200000"). The old countFabrications required the FULL
   normalized value to appear in the profile text, so grounded arithmetic got
   flagged. Fixed in Batch E (prove-100-jobs.ts): a value is grounded when its
   full norm matches OR every digit-run is in a profile-derived number pool
   (salary, /12 monthly, /100000 LPA, "X lpa/lakh" phrases in profile text).
   Digits matching no grounded number are still flagged. Honest caveat: this
   fixes the detector class; if run I's fab was a different row, the next
   strike names company/question/value in the report.** [DONE-DETECTOR /
   row-unconfirmed]
4. Perf: meanSecondsPerField 9.69 (run I) — **8.91 in run J** — typeahead 2.5s
   wait + FILL-SLOW hotspots; re-check after (b) lands (run K+). [OPEN]
5. Sanctioned classes (captcha/recaptcha/console-code) — prefilter candidates:
   - recaptcha-enterprise sitekey detection pre-browser (saves 100-300s/lane):
     **LANDED (Batch E, prove-100-jobs.ts preSweep): bounded HTML fetch of
     greenhouse/lever URLs, exclude on `recaptcha/enterprise` script markers.
     PRECISION CORRECTION: Ashby must NOT be sniffed — its CSP lists recaptcha
     but its submits verify fine (Bjak 17/17 run J).** [DONE]
   - lever PARKED_LEVER_CARDS_SCAN_GAP board skip: **STALE ITEM — Batch A fixed
     the cards class and the drain branch is gone. What remains is history
     hygiene: tenants struck before Batch A stay excluded via the handheld
     ledger scan (Batch E, loadCandidates).** [DONE-as-history-skip]
   - >2 aria-invalid before any interaction = divergence-class skip:
     **LANDED (Batch E, runner.ts fill loop, iteration 0): >2 visible
     `[aria-invalid="true"]` before the first fill touch on non-Workday parks
     as PARKED_FORM_STATE_DIVERGENCE; drain-handholds parks the class without
     a rerun.** [DONE]

## Web-informed patterns (checked 2026-12-05)
- React v16.14 ReactDOMInput source (fetched): controlled inputs gate the
  change event through `updateValueIfChanged`/`_valueTracker`; a value set
  without the tracker reset + native setter is ignored on the React side even
  when the DOM shows it. This is exactly why (a) alone could not clear the
  bucket and (b) is the real fix.
- Playwright fill() docs: fill focuses, sets the value and fires `input`; it
  does not reset React's internal tracker, so strict controlled embeds keep
  stale state — the native-setter commit after fill() is the community-
  canonical complement and already the codebase pattern (humanType, GEN-196).
- recaptcha-enterprise = invisible, script markers
  `recaptcha.net/recaptcha/enterprise` / `google.com/recaptcha/enterprise` /
  `grecaptcha.enterprise`; 428 Precondition Required = challenge-missing gate:
  immediate defer (Batch C, LIVE-CONFIRMED on konradgroup run J: `REPLACED ...
  recaptcha_enterprise_428`; re-confirmed on rzr run K 21:49 IST — clr CSP
  refusals + 428, parked in seconds instead of grinding 200-285s).
- Greenhouse dev docs gate the embed details behind sign-in; the board-POST
  receipt behavior stays evidenced from run logs (dispatch -> form unmount),
  not docs. [evidence note, not a blocker]

## Supply warning (new, from run J)
Run J evaluated only 20/100 — the gate exhausted its pool (queue +
zero-attempt paused_for_review rows) and exited early. The 100 aggregate is
unreachable without refill: the drain/backfill must requeue fresh eligible
rows between gate runs, or the gate must widen its candidate filter. Watch
"Ran out of live jobs" in the run log; treat pool exhaustion as a pass-2
trigger, not a handhold one. [OPEN]

## Cycle discipline (repeat)
Fix batch (tsc + test:fast quiet window + lint ratchet) -> commit -> restart
gate -> handhold receipt-class first (counts!) -> note ledgers -> park walls
with exact question -> repeat until 100 aggregate. **NITPICK ADDITIONS: (1)
never run test:fast while 3 gate lanes are live (v5 DON'T list) — quiet window
means between runs; (2) struck-vs-handheld ledger diff is the backlog,
re-baseline only at a gate-run boundary; (3) tsc before commit uses
tsconfig.build.json --noEmit.**

## Batch E landed this session (2026-12-05, commits 9aa44bc/97071d4/7548d2e/c38a758)
- runner.ts: native-setter commit on the main fill path (1b); divergence
  prefilter park (5c); no-receipt handler no longer overwrites a
  `captcha_deferred` reason set by the poll-loop 428 defer (Bjak run-L
  evidence: submit challenged — was about to be mis-bucketed AMBIGUOUS).
- submit-receipt.ts: Ashby submitApplicationFormAction / nested shapes (2a).
- prove-100-jobs.ts: recaptcha-enterprise HTML prefilter (5a) — **first run
  excluded 40 live boards before any browser spawned**; lever-gap ledger
  skip (5b); fabrication-detector grounded-number pool (3); markApplied
  writes receipt-verified rows back as applied so verified submits are never
  re-selected (Bjak verified in run K was re-burned in run L before this).
- drain-handholds.ts: PARKED_FORM_STATE_DIVERGENCE sanctioned park (5c);
  pending entries sorted receipt-class first (cycle discipline).
- Lesson: the 2026-12-05 chrome-kill during a gate restart used the
  autoapply-owner marker and killed the drain's in-flight handhold browser
  too — kill gate chromes only when their parent chain is dead, or expect a
  silently dead drain (log showed no error).
- Watch-item: lever visual-grid replacements cluster (6+ in run L's first
  minutes). Sanctioned parks, but if they dominate the stringent-first pool,
  consider a host-level cooldown like the captcha quarantine file.