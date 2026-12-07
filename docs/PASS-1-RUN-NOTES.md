# PASS-1 RUN NOTES (live findings, pass-2 input)

Append findings as pass 1 runs. Everything here is hot-path work for pass 2.

## Finding 1 — LLM batch latency is the remaining 180s STEP_TIMEOUT killer
CONVERGENCE-02 (single scan per iteration) is not sufficient: 25-58-field
single-page Greenhouse forms STILL circuit-break at exactly 180s because a
handful of custom text questions spend 16-43s EACH (FILL-SLOW probes) when the
remote LLM field resolver is enabled (LLM_FIELD_RESOLVER=1 + API key set).
Observed: Ivanti 29 fields (181.6s), ConnectWise 35 (180.6s), supplyhouse 58
(180.4s) — all killed 1-2 fields short of fully filled.

Fix direction (validate in pass 2):
- Bound each LLM resolver call / batch (e.g. 12s hard cap; batch resolve once
  with a deadline, never serialize per-field).
- Prefer deterministic rules first (sponsorship/eligibility/referral/privacy/
  outside-employment are all rule-covered) — LLM only as the last resort, not
  the default for "are you eligible to work" class questions.
- handhold-job.ts already reruns deterministic-only (deletes LLM_FIELD_RESOLVER
  + API keys) and those fields fill in <2s each.

## Finding 3 — large forms need their real step budget (STEP-BREAKER-06)
A 58-field Greenhouse form (supplyhouse) measures 322s+ of deterministic-only
fill with stealth pacing (uploads ~28s, per-field 1-3s, +fuzzy typeaheads).
The breaker's `min(180s hard cap, 90s + 4s×fieldsFound)` killed it twice at
180s/322s, one field short. Handle: `AUTOAPPLY_STEP_BUDGET_CAP_MS` env override
wired into runner.ts stepBudgetCapMs; live gate + handhold set 600s. Idle stall
(45s) + watchdog still bound true hangs. Rethink in pass 2: parallelism inside
the pass (batching LLM resolves concurrently, parallel file uploads) would cut
wall time instead of just granting budget; consider steady-state pacing
reduction for large forms (stealth typing 20-50ms/char is the dominant cost).

## Finding 4 — Inallmedia anonymous required select (Breezy)
"Personal Details — Field" select, no label, no aria-label, no name; Breezy
mounts the application form as SPA so a clean HTTP probe sees zero controls.
7/8 fields filled; the select's question is unknowable without mounted-DOM
label extraction → parked for human (gap ledger row recorded). Pass 2: for
Breezy, when a control has NO label, fall back to section-heading + ordinal
("Personal Details select #1") and log it as a soft-required field instead of
hard-failing; or capture the mounted DOM into the evidence bundle for review.

## Finding 6 — Metabase human-gap: console-code bot filter + city/country card
Metabase (lever) requires TWO card fields the runner cannot label:
1. `cards[cd14dc9b...][field0]` label "(city, country)✱" — added grounded rule
   `city_country_composite` in answers.ts (fills 'Bengaluru, India').
2. `cards[48979403...][field0]` label "What is the application code found in
   the browser console at https://metabase.com/jobs (to help us filter out
   robots)✱" — ANTI-BOT console code. Probed metabase.com/jobs with console +
   network capture: no code is emitted headless. Human-gap (same class as
   captcha); parked. Pass 2: treat console-code questions as human-only
   (`isHumanOnlyPrompt`) so they never burn budget, and surface them in
   review.

## Finding 8 — Lever card controls invisible to the fill scan (systemic)
Metabase, Safe Security, HighLevel (and likely Onit/CLO/Wing/Hevo) all park on
REQUIRED `cards[uuid][fieldN]` controls the runner's scan never sees: only
identity/resume fields get actions; submit-time healer logs
`Invalid visible control: TEXTAREA/INPUT cards[..]: Please fill out this
field`. Labels exist in the DOM (`.application-label .text`) and options exist
("90 days or less", "60 days or less" notice-period radios). Scoped answers
cannot help because resolution never runs. THE top pass-2 fix: lever cards
scan visibility + label extraction (annotate's lever fallback is not reaching
these controls — likely an `aria-hidden`/ancestor-filter or the
`cards[...]`-question purge in distiller.ts line 707), plus option-radios
across `[fieldN]` siblings. 3+ jobs parked on this class with gaps recorded
per session.

## Finding 7 — DeepIntent submit-clicked with validation/client error (11/11)
Submit dispatched, receipt not observed, client error flag set — the
SUBMIT-RECEIPT-02 "ambiguousDispatch" class; handhold rerun follows (may be a
404-on-receipt-URL or client-side validation banner). Pass 2: strengthen the
Ashby receipt matcher to also accept `data.application`/`result` shapes and
probe the client error DOM at submit time.

### DeepIntent follow-up (2 handhold runs): submit click emits NO network
request; html gets `data-autoapply-client-error`; zero failed actions and zero
lastNetworkValidationErrors. Conclusion: an in-page JS exception/validator
blocks the submit before dispatch. Pass 2: attach `page.on('pageerror')` +
'console' error capture during the submit phase and store the text in
report.logs; log every invalid visible control's label at bounce time. Until
then DeepIntent-class parks as client_error_no_request.

## Finding 9 — submission-phase 200-270s hangs (SUBMIT-RECEIPT-03, fixed live)
psg/Graviton/lynxanalytics/prodigal/commerceiq/Sauce Labs all died
"submission:submitting" after 200-270s with 0 receipts. `observer.drain()` is
bounded (5s) and captureEvidence early-returns without a receipt, so the hang
is the post-click in-page OTP/mailbox flow:
`completeInPageEmailVerificationIfPrompted` runs externally to every 20s
deadline (post-click 3s wait, post-deadline, healed-retry) and its mailbox
waits can stretch minutes while heartbeats keep the watchdog idle-check quiet;
the run then only dies at the field-extended total ceiling. Fix: all three
call sites wrapped in withFieldDeadline(20s) — applied in runner.ts
(SUBMIT-RECEIPT-03), typecheck clean. Verify on the next greenhouse submits
(should end in <45s post-click max, receipt or parked with evidence).

## Finding 10 — prodigal/psg repeat the 200-285s submission:submitting death (run E)
psg died at 235838ms (lane 1, 13:05-13:08 IST) with `last progress:
submission:submitting` on the SUBMIT-RECEIPT-03 fixed runner — the residual
path is real and NOT one of the three bounded mailbox probes. prodigal also
re-appeared on the lanes 13:17 IST. Batch A (PASS 2) now attaches pageerror +
console listener pairs during the submit phase: every error/warning streams
`[SUBMIT-CAPTURE]` lines (deduped consecutive, 300-char cap) next to the
existing stage logs, so the next death of this class names its killer.

## Finding 11 — Wing Assistant live: lever cards + referral select value-stick
Live 13:08 IST: `SELECT cards[000adbe5...][field0]` flagged invalid after a
semantic-memory attempt ("How did you hear about this job?"), `INPUT[field2]`
"Type your response" never got an action (no penalize line), `INPUT[field3]`
option-text labels ("Administrative/ Executive Assistance", "Construction")
prove per-option label boxes with the group question elsewhere. Root-caused in
Batch A: label is the PRECEDING SIBLING of the field container, invisible to
the ancestor-only walk; plus multi-label boxes steal their first label.
Fix landed (findLeverSiblingQuestionLabel in distiller.ts + runner.ts inline,
mirror-checked by gen-235-240): re-run Wing/Metabase class jobs after the
gate restart to confirm the select value sticks (it may ALSO need the
change-event path if the self-learned value was rejected for a reason other
than label resolution — watch for repeat "Please select an item in the list"
invalid lines with a CORRECT question text).

## Finding 12 — energyexemplarllc: typeahead path burns plain-text hint fields
13:10 IST: `current location (example: pune/bangalore)*` quarantined at 5s by
the combobox fill (FIELD_TIMEOUT + Escape). The question text itself says the
field accepts free text; the typeahead path never finds options and the
keyboard fallback leaves no readback. Batch A: option wait 900->2500ms,
page-scope menu retry (Greenhouse portals mount in the top document), and a
plain-text fill+blur fallback gated to inputs WITHOUT combobox roles. True
typeaheads (Location (City)* class) remain on the fix list until confirmed.

## Finding 14 — the 200-285s submit hang class is NAMED: recaptcha-enterprise 428
[SUBMIT-CAPTURE] on lynxanalytics (13:59 IST, run F): click dispatched with
`prior dispatchRequests=0`, then console.error spam "Connecting to
'https://www.recaptcha.net/recaptcha/enterprise/clr?k=6Lfmcbcp...' violates the
Content Security Policy directive: connect-src 'self'..." (repeated), then
"Failed to load resource: the server responded with a status of 428 ()", then
`receipt watch settled: verified=false dispatchRequests=1 elapsedMs=41055` —
and the run ground on through mailbox/healer/deadline (the legacy 200-285s
submission:submitting deaths). Headless cannot satisfy recaptcha-enterprise;
the console evidence names the class. energyexemplarllc ALSO logged a bare 428
console error at 13:56:55 but SUBMITTED 10/10 — its 428 was not preceded by
recaptcha clr refusals, so the defer rule requires BOTH has428 AND recaptcha
evidence (request URL or console capture).
FIX (Batch B): `deferCaptcha(report, 'recaptcha_enterprise_428')` — new
explicit-code param on deferCaptcha; `isRecaptchaEnterprise428()` guard runs
at the top of the post-click greenhouse block AND in the poll loop; parks as
`captcha_deferred:recaptcha_enterprise_428` in seconds instead of grinding.
Tests: captcha-deferral explicit-code case + gen-235-240 mirror marker.
Batch C (run-H re-check, 14:52 IST): the first guard never fired — the 428
does NOT land in report.submission.requests (interceptor records the
successful POST only; dispatchRequests=1 with no 428 row; the 428 is a
failed resource load visible ONLY in the console capture). lynxanalytics
ground 206551ms again despite full console evidence. Guard now reads BOTH
channels (requests OR submitCapture console for recaptcha and for 428), and
the recaptcha clr CSP refusal alone defers once 10s have elapsed — the clr
refusal by itself proves the enterprise class.

## Finding 15 — energyexemplarllc SUBMITTED 10/10 (FIRST Greenhouse win)
Typeahead/plain-fill gating from Batch A works live: the "current location
(example: pune/bangalore)" plain-input fallback filled, the form went through
submit with a receipt, 10/10 fields. Keep the gating; watch for a repeat to
confirm it wasn't a one-off.

## Finding 16 — Wing Assistant live web capture (2026-12-05, posting OPEN)
Fetched https://jobs.lever.co/getwingapp/934adc4e-6f13-4e6b-ae22-526502280c32/apply
live: posting open, full form rendered, NO visible captcha in the static HTML
(any submit gating is JS-driven — check drain7 [SUBMIT-CAPTURE] on Wing for
recaptcha-enterprise reload = PARK class like NETGEAR/rzr). Question set
names the live blockers:
- "Desired salary per month (in your local currency) ✱" — NUMBER-style monthly
  field; annual-phrase answers get validation-bounced. FIX LANDED: answers.ts
  `salary_monthly_grounded` (expected CTC / 12, pure arithmetic).
- "Are you available to work during the US timezone required for this
  position? ✱ Yes/No" — NO grounded fact -> park (never fabricate).
- "Wing Assistants are enrolled in a screen monitoring program for QA
  purposes. Are you okay with this arrangement? ✱ Yes/No" — no profile fact
  -> park.
- "Are you open to helping clients with standard virtual assistant/admin
  tasks in addition to the specialized tasks? ✱ Yes/No" — no fact -> park.
- "How did you hear about this job?" select + "If you were referred, enter
  their full name" conditional + "Which industries have you worked in?"
  checkboxes — all covered by existing rules/labels.

## Finding 17 — Keyloop (lever) ethnicity survey park: optional question, no
## matching option, profile says prefer-not-disclose (2026-12-06, 11:05 IST)

Session autoaply_1795540163679_r4octw (Keyloop, https://jobs.lever.co/keyloop/
9ad6fad2-0bf9-4d42-9186-dbdef559c5ca/apply) paused with 9x "I identify my
ethnicity asSelect all that apply" needs_review rows (surveysResponses
checkbox group). Grounded probe of the live apply page (HTTP 200):

- The survey question is `"required":false` in Lever's embedded JSON — an
  OPTIONAL demographic survey field, yet the runner surfaced all its checkboxes
  as needs_review blockers and paused the session.
- The 9 options are fixed ("White / Caucasian", "Hispanic, Latino, or Spanish
  origin", "Black or African American", "Asian", "Native Hawaiian or other
  Pacific Islander", "Indigenous Peoples, First Nations, Native American, or
  Alaska Native", "Middle Eastern or North African", "Some other race,
  ethnicity, or origin", "Indian") — there is NO "Prefer not to disclose"
  checkbox on this form.
- Profile EEO fact is raceOrEthnicity = "Prefer not to disclose". With no
  matching option, selecting any checkbox would contradict the profile and
  count as fabrication → PARKED with the exact question text; no rerun.

The omnidian scoped answer "I identify my ethnicity asSelect all that apply" →
"Prefer not to disclose" (candidate.json) must NOT be reused for keyloop: that
employer's form apparently offers the option, this one does not. EMPLOYER_SCOPED
answers are per-employer exactly because option sets differ.

Pass 2 fix (new): treat `required:false` Lever survey groups (ethnicity/gender/
veteran/disability block) as skip-if-unanswered — never needs_review blockers.
Gruve "The work location will be Navi Mumbai, Are you comfortable?*" already
has its EMPLOYER_SCOPED answer (true) on file; drain7 scanned zero pending
sessions, so no rerun target exists this cycle.

## Finding 13 — pre-existing: lever loop test resume read-back flake (not Batch A)
`lever observed form fills...` in portal-snapshots.test.ts fails at the resume
bytes assertion (`files[0]` undefined) IDENTICALLY on the stashed pre-Batch-A
baseline and on the Batch-A tree. The lever resume parser flow re-renders the
`.invisible-resume-upload` input in this synthetic fixture (HITL popup + async
parser wait interact with the file handle). Do not treat this as a regression;
the dedicated PASS-2 P0 leverCards test is the authoritative lever-cards
contract. If it matters later, assert the upload via the runner report action
instead of a DOM re-read.
Post-restart runs: Bjak 17/17 submitted (Ashby receipt observed), Smallest 6/6
submitted — SUBMIT-RECEIPT-02 createApplication matching works on fresh
submissions. The "no receipt" class that remains is the stale-checkpoint
resume case (previous-submit guard), which is correct anti-duplicate behavior.

## Finding 2 — Smallest (Ashby) first-run submit receipt miss (RESOLVED IN FINDING 5)
"Submit clicked but no receipt observed" on pass 1; handhold resume showed the
runner's existing-submit guard ("A previous submit may have reached the
employer") with the form unmounted — dispatch proven, receipt unconfirmed.
Resolution: HANDHELD_SUBMITTED_ON_EVIDENCE, no retry (duplicate risk).
Receipt observation for Ashby createApplication still missed the winning call
shape — SUBMIT-RECEIPT-02 was applied but must be confirmed against a fresh
Ashby receipt in pass 2.