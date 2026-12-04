# PASS-2 FIX LIST (from pass-1 live evidence, 4 Dec 2026)

Ranked by jobs affected. Every item has live evidence in the linked finding.
Status column updated after Batch A (2026-12-04).

## P0 — lever cards scan visibility (Metabase, Safe Security, HighLevel,
## Onit, CLO, Hevo, Wing, ValGenesis... 8+ jobs) — [DONE Batch A]
Required `cards[uuid][fieldN]` controls are invisible to the fill scan; only
identity/resume get actions; submit healer logs them invalid. Labels + options
exist in the DOM. Root cause found: lever renders each question label in a
PRECEDING SIBLING `li.application-question` / `.application-label` while the
control sits in the sibling `li.application-field`; the annotate walk only
climbed ancestors, so labels resolved to placeholder ("Type your response") /
name. A second variant: a multi-question box (ul) had its FIRST label stolen
for every control via `box.querySelector('.application-label')`.
Fix (Batch A): `findLeverSiblingQuestionLabel(el)` — walks previous siblings
at up to 4 ancestor levels, stops at any sibling containing another control
(checkbox option labels don't block the group label), mirrored verbatim in
distiller.ts and the runner.ts inline annotate; multi-label boxes no longer
use explicitTitle/candidateText (label-steal guard). Regression:
portal-snapshots `leverCards` fixture + dedicated test (per-field question
text + grounded referral select value). (Finding 8)

## P1 — submission-phase residual hang (psg/prodigal repeated 200-285s) —
## [RESOLVED Batch B — recaptcha-enterprise 428 immediate defer]
SUBMIT-RECEIPT-03 bounded the three OTP/mailbox probes but psg and prodigal
STILL died at submission:submitting (229s/285s on the fixed runner; psg again
235838ms on run E lane 1). Batch A added submit-phase telemetry ([SUBMIT-CAPTURE]
pageerror + console capture with stage markers). Batch B (Finding 14): the
class is NAMED — lynxanalytics console shows recaptcha-enterprise `clr` being
CSP-refused + HTTP 428 on the submit POST; headless cannot satisfy it.
Fix: `deferCaptcha(report, 'recaptcha_enterprise_428')` (new explicit-code
param) + `isRecaptchaEnterprise428()` guards at the top of the post-click
greenhouse block AND in the poll loop; parks in seconds as
`captcha_deferred:recaptcha_enterprise_428` instead of grinding. Careful not
to over-defer: energyexemplarllc logged a bare 428 console error yet
SUBMITTED 10/10 — the rule requires 428 AND recaptcha evidence (request URL
or console capture). Tests: captcha-deferral explicit-code + gen-235-240
marker. Remaining watch: psg/prodigal may be the SAME class; confirm their
SUBMIT-CAPTURE lines show recaptcha on the next occurrence.
(Finding 9, Finding 7, Finding 14)

## P1 — Greenhouse board-POST receipts (rzr) — [OPEN]
Successful `boards.greenhouse.io/<tenant>/jobs/<id>` POST (phase dispatched)
with form unmount never verifies as receipt (matchesAtsEndpoint misses it);
rzr additionally carries a recaptcha enterprise reload. Fix: accept
job-URL POST 2xx + form-unmounted as receipt when no challenge mounted;
expand matchesAtsEndpoint. (rzr outcome record)

## P2 — city/typeahead timeout (supplyhouse Location (City)*) — [PARTIAL Batch A]
`field_timeout_quarantined` persists even at 20s FIELD_DEADLINE. Batch A:
option-wait 900ms -> 2500ms; page-scope option retry when the frame-scoped
locator sees nothing (Greenhouse embeds mount menus in the top document);
plain-text fill+blur fallback for non-combobox inputs ("current location
(example: pune/bangalore)" class — free-text hint fields must not burn the
typeahead path). True combobox typeaheads (Location (City)*) still need
suggestion-click semantics verified on the next run.

## P2 — compensation phrasing (Rwazi fixed live; generalise) — [OPEN]
minimum-annual-base + easy-'yes' rules added (answers.ts compensation_minimum_grounded).
Add regression test; also map "minimum base" select-option forms.

## P2 — anti-bot console-code questions (Metabase) — [DONE Batch A]
"application code found in the browser console" -> isHumanOnlyPrompt; no
headless code emitted. Regex: `code ... browser console` / `browser console
... code` / `filter out robots` / `anti-bot code`. Tests in epic4-answers.
(Finding 6)

## P2 — Breezy anonymous required select (Inallmedia) — [OPEN]
Section-heading+ordinal label fallback; mounted-DOM evidence bundle. (Finding 4)

## P2 — form-state divergence (schrdinger: whole form marked invalid at heal)
— [OPEN]
>2 controls invalid at heal time => page state diverged (SPA reset); re-scan +
re-fill from checkpoint instead of one-shot heal. (Finding 7 follow-up)

## P2 — LLM batch latency (Finding 1): bound per-call 12s, batch-parallel,
deterministic-first ordering for eligibility/sponsorship-class questions. — [OPEN]

## P2 — receipt matcher for Ashby `data.application`/`result` shapes
(Findings 5/7) + stale-checkpoint resume classification (keep guard). — [OPEN]

## Gate hygiene — sum scorecards across restarted runs; dedupe gate re-visits
of rows with prior submissionAttempted checkpoints (Smallest/Hyde re-eval). — [OPEN]