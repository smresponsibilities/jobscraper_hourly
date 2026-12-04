# PASS-3 TRIAGE — 2026-12-05 (three-pass: fix what is fixable, handhold, note, repeat)

Source of truth: run-I scorecard (out/prove-100-report.md was overwritten by run J —
run-I numbers are in v5), Findings 1-17, PASS-2-FIX-LIST. Goal: shrink the three
big buckets with code BEFORE handholding, convert parks to submits, repeat.

## Where we lack (ranked by strike count)
1. VALIDATION_OR_UNFILLED 75/102 — filled but bounced at submit:
   - (a) STALE aria-invalid: GH embed keeps aria-invalid=true after React adopts
     the value. FIX LANDED (Batch D, validation-healer.ts): non-empty value +
     no error element in container = not invalid, skip; selects need
     selectedIndex>0, checkboxes need checked. Watch run J|K for the bucket to
     shrink; sonicwall/schrdinger re-strikes are the tell.
   - (b) React controlled inputs: Playwright fill() fires 'input'; React 16+
     value-tracker needs the native setter (already used in the security-code
     path — port it to the main fill path if (a) does not clear the bounces).
   - (c) Unmapped required questions (real gaps): each HANDHOLD-FAIL names one;
     add grounded rules (Finding-16 pattern: probe live URL -> rule -> test).
2. AMBIGUOUS_DISPATCH 18 + receiptVerifiedRate 9.1% — receipts missed:
   - Ashby matcher: accept data.application / result nested shapes.
   - GH board-URL POST 2xx + form unmount = receipt (rzr-class POSTs; if
     recaptcha-involved -> PARK, not count).
   - Reconciliation script exists (scripts/reconcile-ambiguous-submissions.ts) —
     run it and re-classify 428/recaptcha rows.
3. fab=1 — one fabrication flagged in run I. Locate in run-history (company/
   question/value), remove or ground the rule, add exact text to never-fabricate.
4. Perf: meanSecondsPerField 9.69 vs 3.5 — typeahead 2.5s wait + FILL-SLOW
   hotspots; re-check after (a).
5. Sanctioned classes (captcha/recaptcha/console-code) — prefilter candidates:
   recaptcha-enterprise sitekey detection pre-browser (saves 100-300s/lane);
   lever PARKED_LEVER_CARDS_SCAN_GAP board skip; >2 aria-invalid before any
   interaction = divergence-class skip.

## Web-informed patterns (checked 2026-12-05)
- Playwright docs: fill() focuses + fires 'input' only. React 16+ tracker
  requires the native setter + input event (community canonical fix) — port
  from the security-code path for the main fill when needed.
- recaptcha-enterprise = invisible, sitekey in HTML; 428 Precondition Required =
  challenge-missing gate: immediate defer (Batch C, LIVE-CONFIRMED on
  konradgroup run J: `REPLACED ... recaptcha_enterprise_428`).

## Cycle discipline (repeat)
Fix batch (tsc + test:fast quiet window + lint ratchet) -> commit -> restart
gate -> handhold receipt-class first (counts!) -> note ledgers -> park walls
with exact question -> repeat until 100 aggregate.