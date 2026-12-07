# Why the gate recorded zero submissions — 6 December 2026

## What stopped this run

The rolling live report generated at 01:20 IST on December 6 had **27 evaluated jobs, zero recorded submit attempts and zero verified receipts**. Five additional jobs were replaced for CAPTCHA or closure; the report combines those reasons. Lever filled 215/242 counted fields across 22 jobs. Breezy filled 64/68 across five. The combined 279/310 gives 90% field fill. A required field left empty on each form can still yield zero completed applications. Timeout rows also contribute zero fields to that denominator even when earlier work occurred.

| Last recorded outcome | Jobs | Evidence |
|---|---:|---|
| Validation or unanswered fields | 14 | Megaport reported 23/23 but the final DOM still had an empty required textarea. Zeta’s drain rerun stopped at current CTC, 14/15. |
| Timeout or stall | 8 | 100MS and Distro reported 0/0 despite last progress at “filled:website.” The timeout handler constructs a new zero-counter report. The exact operation after that heartbeat is unknown. |
| Next did not change form | 4 | Four rows have this exact terminal reason. A click alone establishes neither a step change nor whether inline validation prevented it. |
| No fields observed | 1 | The runner paused before submission. Capture the landing page and frame inventory to distinguish an entry failure from an empty form. |

Sources: out/prove-100-report.json, out/prove-100-report.md, the retained per-job partial reports under out/prove-100-sessions and out/pass-2-drain7.log. This snapshot precedes later activity in pass-1-live.log. It does not establish a lifetime submission total.

## Fix order for GLM

1. **Replay known-answer failures first.** Use Zeta current CTC and Megaport notice period as local Lever fixtures. Trace question label → normalized intent → profile key → formatted value → actual widget value after blur → required validation. The profile contains currentSalary, salaryCurrency, noticePeriodDays and country-specific authorization keys. Check meaning and value before use: last pay and current pay can differ, and zero days is a valid notice period. Test zero, missing facts, LPA versus annual INR, and country mismatch. Pass when an exact supported answer persists and an unsupported answer pauses.
2. **Make required-control accounting agree with the page.** Preserve Megaport’s last required textarea and the separate future-contact consent control. Record distinct controls discovered, validated and unresolved; count radio options as one question. MoonPay’s currency control timed out and its personal crypto-ownership radio remained unanswered. Implement selection/read-back for the currency control. Leave personal declarations and optional consent to an explicit candidate choice. For ION, use the profile graduation year only for the matching degree. Class X/XII percentages do not establish passing years. Pass when an invalid form cannot report full completion and the output names each outstanding question once.
3. **Recover the timeout evidence before tuning budgets.** scripts/prove-100-jobs.ts creates a zero-field result on timeout. Merge the latest partial report only when the job and attempt identities match. Preserve elapsed phase, last completed control and last pending operation. Inject a timeout after three fills and a stale checkpoint from an earlier attempt. Expect three retained fills for the current attempt and no stale credit. Use the resulting timings to repair the actual blocking operation.
4. **Diagnose navigation with one Breezy fixture and one empty-entry fixture.** Capture before/after URL, frame, heading, required validation messages and control identifiers. Test a real step change, delayed step mount, same-page rejection and empty frame. A rejected Next must identify its blocker. Repeating the same unchanged state must terminate with actionable evidence.
5. **Keep uncertain dispatches durable.** Session cleanup can precede the SQLite applied-state write. Test a crash between those operations with a temporary database. Persist receipt or uncertain-dispatch evidence first. Restart gate and drain together; require a single owner and no duplicate dispatch. Preserve the original detailed handhold record when adding a parked verdict.

## Review of the supplied ChatGPT prompt

The prompt describes a different cohort: ten previously challenge-locked jobs. It reports zero submissions and zero successful automated challenge completions. The inspected 176-line agent log contained no positive click-count line and seven lines mentioning a timeout or 503. Those counts describe log lines, not seven distinct failed jobs. The prompt's claim that every failure is diagnosed is stronger than the evidence. A click would prove an input event only. An employer confirmation tied to the requisition is the submission proof.

For a challenged application, park it and offer manual completion in the original employer session. Preserve the job ID, intended résumé and existing dispatch state. After manual completion, reconcile the employer receipt before retry. Avoid a second submit while the first outcome is unknown. The 27-job evidence supports fixing validation and stalled transitions independently of this challenge cohort.

## Remaining audit and release checks

* **Résumé** — Nine PDF/Word pairs passed document and routing checks. Retained-file hashes can prove local bytes. A page-wide Remove button can still belong to another attachment. Test with an empty résumé slot and a populated cover-letter slot before trusting upload verification.
* **Polling and RAM** — Cline and the watchdog can both launch the drain. A prior scheduled run and a one-lane setting do not prove exclusive ownership. Test simultaneous claims and memory before launch/after close. Reap only a process with verified ownership; an unrelated browser must survive.
* **Supply and outcomes** — This run contains no evaluated Greenhouse or Ashby rows despite both being configured. Capture eligible counts before and after each filter before diagnosing starvation. Separate mailbox acknowledgments, assessments and interviews and join by requisition before reporting recruiter conversion.
* **Acceptance** — Reproduce the first two blockers with the employer-facing submit action disabled. Then freeze 100 eligible requisitions, retain failures in the denominator, and count distinct applications that reach validated review. The requested 90% requires 90 such jobs. Publish attempts, verified receipts, uncertain dispatches and manual challenges separately. Do not restart an unchanged batch as evidence of improvement.

Companion detail: docs/RESUME-FLOW-TICKETS-20261205.md and docs/LOCAL-FILL-90-PLANNER.md. This was a document-only audit; the proposed repairs and acceptance tests have not been executed.
