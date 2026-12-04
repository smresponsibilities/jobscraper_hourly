# PASS-2 FIX LIST (from pass-1 live evidence, 4 Dec 2026)

Ranked by jobs affected. Every item has live evidence in the linked finding.

## P0 — lever cards scan visibility (Metabase, Safe Security, HighLevel,
## Onit, CLO, Hevo, Wing, ValGenesis... 8+ jobs)
Required `cards[uuid][fieldN]` controls are invisible to the fill scan; only
identity/resume get actions; submit healer logs them invalid. Labels + options
exist in the DOM. Suspects: annotate ancestor/aria-hidden filter or the
`cards[...]`-question purge in distiller.ts:707. Fix: make lever cards
controls scannable with label + sibling-option harvesting; treat
placeholder-only labels ("Type your response") as soft-required. (Finding 8)

## P1 — submission-phase residual hang (psg/prodigal repeated 200-285s)
SUBMIT-RECEIPT-03 bounded the three OTP/mailbox probes but psg and prodigal
STILL died at submission:submitting (229s/285s) on the fixed runner. Residual
path unknown — need submit-phase telemetry: attach pageerror + console error
capture + stage timestamps around click->receipt-wait->healer->finally.
(Finding 9, Finding 7)

## P1 — Greenhouse board-POST receipts (rzr)
Successful `boards.greenhouse.io/<tenant>/jobs/<id>` POST (phase dispatched)
with form unmount never verifies as receipt (matchesAtsEndpoint misses it);
rzr additionally carries a recaptcha enterprise reload. Fix: accept
job-URL POST 2xx + form-unmounted as receipt when no challenge mounted;
expand matchesAtsEndpoint. (rzr outcome record)

## P2 — city/typeahead timeout (supplyhouse Location (City)*)
`field_timeout_quarantined` persists even at 20s FIELD_DEADLINE; the
Greenhouse location typeahead needs suggestion-click semantics, not text fill.
Fix: city-class inputs -> type -> wait suggestion -> Enter/blur flow; verify.

## P2 — compensation phrasing (Rwazi fixed live; generalise)
minimum-annual-base + easy-'yes' rules added (answers.ts compensation_minimum_grounded).
Add regression test; also map "minimum base" select-option forms.

## P2 — anti-bot console-code questions (Metabase)
"application code found in the browser console" -> isHumanOnlyPrompt; no
headless code emitted. (Finding 6)

## P2 — Breezy anonymous required select (Inallmedia)
Section-heading+ordinal label fallback; mounted-DOM evidence bundle. (Finding 4)

## P2 — form-state divergence (schrdinger: whole form marked invalid at heal)
>2 controls invalid at heal time => page state diverged (SPA reset); re-scan +
re-fill from checkpoint instead of one-shot heal. (Finding 7 follow-up)

## P2 — LLM batch latency (Finding 1): bound per-call 12s, batch-parallel,
deterministic-first ordering for eligibility/sponsorship-class questions.

## P2 — receipt matcher for Ashby `data.application`/`result` shapes
(Findings 5/7) + stale-checkpoint resume classification (keep guard).

## Gate hygiene — sum scorecards across restarted runs; dedupe gate re-visits
of rows with prior submissionAttempted checkpoints (Smallest/Hyde re-eval).