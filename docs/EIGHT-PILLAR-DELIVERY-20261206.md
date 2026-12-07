# Eight-pillar delivery tickets — 6 December 2026

## Baseline and operating order

At revision 69d9260 plus local edits, the 01:20 IST live snapshot evaluated 27 jobs from a target of 48. Five other jobs were replaced. Lever filled 215/242 counted fields and Breezy 64/68. Zero jobs recorded a submit attempt, so receipt success *per dispatch* is undefined in this cohort. Fourteen jobs stopped in validation, eight timed out, four did not advance and one found no fields. Thirteen exceeded the report's duration threshold; this overlaps the outcome buckets. The 90% field count conceals that only 2/18 larger forms met full-fill criteria.

Start P6 durability before enabling more live dispatches. Do P5 validation and timeout replays first for throughput. Use P2–P4 counters to determine whether additional qualified supply would help. Repeated polling cannot change an unanswered question. The eight pillars below describe application processing. Board/news/YC discovery feed P1, hunt feeds P2, office data enriches records, outreach tracks a separate channel, and Scrapling checks transport health.

## Tickets, one handoff at a time

| Ticket | Producer → consumer and key | Implementation steps | Reproduction, failure test and acceptance |
|---|---|---|---|
| P1 Registry integrity | Origin registry → local companies.json → hunt; boardKey identifies ATS, tenant and site | 1. Capture source ref and counts. 2. Merge distinct identities while preserving local fields. 3. Log added, duplicate and rejected records separately. | Use temporary registries with duplicate tenant casing, two sites and malformed input. Repeat identical sync. Expect one insertion per distinct board, zero second-run additions and intact local data after an error. Existing pillar-registry-sync test is the starting point. |
| P2 Intake accounting | Hourly snapshots including origin/data:jobs.json → normalized posting → SQLite applications; canonical requisition | 1. Trace one posting from each configured ATS. 2. Record source ref, freshness, role/location decision, duplicate and insert outcome. 3. Write a per-ATS reconciliation total. | Replay a snapshot twice, then replay a stale posting and two postings with the same title but different requisitions. Verify idempotency, reason for each rejection and retention of distinct postings. A zero insert count is valid only when all inputs are accounted for. |
| P3 Selection and ownership | SQLite queued/review rows → gate pool; job ID plus canonical requisition | 1. Count exclusions after each rule, per platform. 2. Exclude uncertain/terminal dispatches independent of queue status. 3. Reserve a job atomically across gate and drain. | Submit two concurrent claims for one fixture. Precisely one wins. Requeue an uncertain row and verify neither worker dispatches. Explain absent Greenhouse/Ashby rows by actual counts before changing filters. |
| P4 Liveness | Selected URL → HTTP probe → candidate pool or closed disposition | 1. Record definitive closed, reachable and temporarily unavailable separately. 2. Keep dry-run SQLite read-only. 3. Defer temporary failures with bounded retries. | Simulate HTTP 410, an explicit closed marker, 503, timeout and a live page. Only confirmed closure may set skipped_closed. Dry-run must leave all rows unchanged. Report temporary failures separately from closed postings. |
| P5 Required fields and documents | Candidate facts + JD + DOM → verified résumé pair and retained required answers → review | 1. Replay Zeta current CTC and Megaport notice period with units and zero-day cases. 2. Verify radio groups once and scope attachment evidence to its own widget. 3. Capture post-blur errors and Next-step identity. 4. Preserve same-attempt partial progress on timeout. | Megaport 23/23 still showed an empty required textarea. Add that fixture, MoonPay missing personal declaration, stale Remove button in another field, and timeout after three fills. Require exact grounded values, unresolved questions named once, no ready flag while invalid and no invented answer. Run verified-edition tests for role routing and master fallback. |
| P6 Receipt and recovery | Prepared → dispatched → employer confirmation → durable applied record; attempt ID and requisition | 1. Persist dispatch intent. 2. Reconcile employer evidence. 3. Commit outcome before session cleanup. 4. Retain unknown dispatches for manual reconciliation. | Inject failure before/after write and twice during restart. Test network success without a receipt, confirmed success and duplicate confirmation. Count one unique receipt for the confirmed job, zero automatic retries for uncertain dispatch, and no deletion of its evidence. Current gate removes non-struck sessions before the outer markApplied call. |
| P7 Handhold disposition | Struck ledger → handhold → detailed outcome and final disposition; attempt ID | 1. Preserve immutable original action failures. 2. Append disposition separately. 3. Retry only after new candidate facts, a verified fix or a documented transient change. 4. Hand challenges to the applicant in the original session. | Replay one known-answer fix, one missing declaration and one possible prior dispatch. Only the first can advance on new evidence. A second drain cannot overwrite the original failure or inflate the receipt count. |
| P8 Runtime and supervision | Windows watchdog + Cline poll → worker claims → browser trees → cleanup | 1. Assign a single launch owner. 2. Correlate worker PID/creation time, browser root and attempt. 3. Budget memory across gate and drain. 4. Close gracefully, then verify identity before reaping. | Simulate concurrent launch, closed UI, PID reuse, orphaned user browser and low RAM with one active job. Expect one claim, protected in-flight job, no unrelated process termination and a dated heartbeat. Verify reboot recovery separately; interactive logon was observed. |

## Regression procedure

1. Freeze baseline and candidate manifests with the same canonical jobs, mode, profile/résumé revision, fixture versions and submission setting. Store reports under distinct names before rolling output overwrites them. Preserve every started job, including zero-field and blocked jobs. The existing results array omits replacements; keep their IDs and reasons in the manifest.
2. Run the local comparison below. Until COHORT-01 passes, exit 0 means only that the supplied result rows matched under the current key and no boolean outcome declined. It cannot certify cohort identity, completeness or readiness. Exit 1 identifies each lost outcome. Exit 2 rejects invalid inputs, including different jobs or modes. Gains cannot hide a different job regressing. Comparing a report to itself tests the utility only.
3. Separately compare per-ATS counts of invalid required controls, stalls, no-op navigation, unknown dispatches, duplicate submissions, unsupported answers, elapsed time and peak owned memory. Show raw counts and denominators. Treat any duplicate dispatch, unsupported answer or false receipt as a release blocker. Investigate before widening if the fixed fixtures lose a previously verified transition.
4. Run the named local fixtures, then one submission-disabled canary per changed ATS. Expand to 100 preselected eligible requisitions. Require 90 distinct review-ready applications, all required fields retained and valid, zero model calls and zero dry-run dispatches. Report replacements and excluded jobs explicitly. A separate authorized live rollout measures verified receipts per unique job and per actual dispatch. Never submit twice to perform a baseline comparison.
5. Measure interviews separately: link mailbox signals to confirmed requisitions, distinguish acknowledgments, assessments and interview invitations, and show unmatched messages and follow-up window.

PowerShell from D:\Jobscraper-next:

```powershell
node --test tests/compare-application-cohorts.test.mjs
node scripts/compare-application-cohorts.mjs out/baseline.json out/candidate.json
```

The two report paths above are placeholders for archived runs. Detailed recorded failures are in SUBMISSION-BLOCKERS-20261206.md. The ticket table is an implementation backlog. No remote workflow, live submission or crash recovery was exercised in this audit.

## Q-01. Discover unanswered questions on every run

Replay of the current portal-review ledger on 6 December returned 285 entries, 101 resolved, 184 unresolved, 24 missing fact references and zero independently verified. These are ledger entries and can include repeated wording. Run `node_modules\.bin\tsx.cmd scripts/replay-historical-questions.ts` from the repository root to compare.

1. Record each visible required question that lacks a valid answer, including conditional fields revealed after Next. Keep the wording, widget, options, employer, requisition and validation error. Exclude candidate-entered values from diagnostics.
2. Group repeated wording for review. Keep employer-specific questions and incompatible option sets separate. Record newly seen, still open and reopened questions by run. Queue each missing personal fact once.
3. Separate questions about experience, motivation, personal preferences, consent and eligibility. Draft experience answers from the candidate's own evidence. Leave optional unsupported answers blank. Pause required unsupported answers for the candidate. A question about voice AI needs voice AI experience. Android Telecom reminders alone do not establish that.
4. Test with the observed automation prompt, a repeat with a required-field marker, an unrelated voice AI prompt, and a conditional required dropdown. Pass when the repeat creates one review item, the unrelated prompt never gets the automation answer, and an invalid required answer blocks dispatch.
5. Compare the same frozen forms before and after. Track distinct newly resolved questions, unsupported answers, validated applications and employer receipts separately. Reject any change that invents a claim or retries an uncertain dispatch.

### Behavioral answers grounded in Shivam's supplied résumé

**Observed question. Tell us about an instance where you identified an opportunity for automation and implemented a solution.**

At Morgan Stanley, I automated access grants as part of our Snowflake deployment process. I used Liquibase to define 135 role-based grants across more than seven schemas and Jenkins to apply them during deployment.

**Practice question. Tell us about a time you led a team.**

I led a four-person team at HackIndia Regionals. We built Chaincode so users could write code, run it and mint a certificate after verification. I implemented the editor and submission flow. We placed third among more than 200 teams.

**Practice question. How have you investigated a performance limit?**

I load-tested a Python ETL pipeline and found that it started thrashing at 140 workers. That gave me a concrete limit to report alongside the 3.9× throughput improvement I measured on the pipeline.

**Personal examples still needed.** For disagreement, failure or difficult feedback, capture one real event, Shivam's decision and the outcome before drafting. For “why this company,” use a verified detail from that employer and the candidate's actual interest.

### Q-02. Dispatch one eligible application without clearing attempt history

The saved dry-run file lists five ready rows. The batch entry point in scripts/submit-verified-ready-jobs.ts clears attempted-job records while building the pool and has a target of 175. Do not use that path as a one-job validation test. Add a single-requisition mode that preserves history, checks current fit and live required-field validity, and stops for any unapproved attestation. Test with a stale ready row, an uncertain prior dispatch and a valid fresh row. The first two must produce zero outbound submissions. The last may dispatch once and may count as submitted only with employer confirmation.

## Post-audit triage at fbc8d37

The [independent report](LINE-BY-LINE-AUDIT-REPORT.md#prioritized-tickets) supplies the implementation tickets. Start with two separate failures. P5 explains why the sampled applications stopped. P6 controls whether a later successful application can be retried after a crash.

**P5 reproduction.** In the subsequent local read of the rolling report, five rows were evaluated and six were replaced. Four evaluated rows reported “Next did not change the form” at 10/13, 25/25, 16/16 and 13/14 fields. The fifth found no fields. None was review-ready. The gate's struck-reason expression in scripts/prove-100-jobs.ts does not match the literal unchanged-Next reason. For a paused row with that reason alone, the gate can discard the session needed to explain the stall.

1. Extend T2 with a local 25/25 fixture whose Next button leaves the same step visible. Record the step identity before and after, visible validation errors and required widget state. Keep the failed attempt for diagnosis with bounded retention.
2. Replay a second fixture where Next advances. Require different step evidence and no false stall. A stalled row must not dispatch. Replay a zero-field fixture separately. Do not treat it as a fully filled form.
3. Compare distinct review-ready requisitions on the same frozen inputs before widening lanes or switching models. The rolling report is overwritten and cannot serve as the baseline for this comparison.

**P6 recovery.** Source check confirmed that the gate removes a non-struck session at line 820 before its caller invokes markApplied at line 945. The write catches errors and only warns. Complete T1 before expanding live dispatch. In a temporary database force a write failure after employer confirmation, restart, and require retained evidence, zero second dispatches and exactly one reconciled receipt. This ordering establishes a crash window. It does not establish that a particular employer received two applications.

Then use T3 for concurrent claims, T4 for one-requisition dispatch, T5 for browser ownership and T6 for per-rule exclusions. REA is relevant to process ownership and cleanup. It provides no employer-form or submission benchmark.

## How the eight pillars interact

| Handoff | What the next stage depends on | What breaks downstream |
|---|---|---|
| P1 registry → P2 intake | A board identity and a snapshot of its postings | Registry deduplication has fixture coverage. Without separate board and per-ATS intake counts, a missing platform cannot be attributed to discovery, intake or later filtering. |
| P2 intake → P3 selection | One queue row per canonical requisition, carrying source and eligibility | Aggregate intake counts cannot explain which rule removed a particular eligible posting. Keep the rejection reason attached to the same requisition. |
| P3 selection → P4 liveness | Exactly one owner for the selected requisition | Gate and drain do not share one atomic claim. A second worker can evaluate the same row while the first still owns the browser attempt. |
| P4 liveness → P5 form | A reachable application URL, or a precise reason to stop | Some policy skips become skipped_closed. That can remove an open posting from future consideration and misstate why the pool shrank. Test an experience mismatch separately from HTTP 410. |
| P5 form → P6 dispatch | Retained required answers, attached résumé, valid controls and a verified transition to review | In the five-row snapshot four Next actions did not advance. Two rows counted every field as filled. None reached review. The page-level cause is still unknown. |
| P5 failure → P7 handhold → P3/P5 | Same-attempt evidence identifying what must change before a retry | The unchanged-Next reason can miss retention. A later disposition can also replace the original evidence. Without that evidence the next run can repeat the same action. |
| P6 receipt → P3 exclusion and P7 reconciliation | Durable dispatch status tied to requisition and attempt | Session deletion can precede the applied write. If that write fails, retain the evidence and prevent automatic redispatch until reconciled. |
| P8 supervision → P3/P5/P7 | A worker with a valid claim, a browser it owns and sufficient memory | Restarting can restore a worker, but cannot fix a bad field or advance a stuck form. Gate and drain need a shared resource budget and owner-checked cleanup. |

**Next proof and information needed.** No new personal information is needed to start. For one unchanged-Next attempt, capture redacted step identity before/after, visible and browser-native validation messages, required widget state and attachment confirmation. Preserve that evidence even when no error is visible. Replay with dispatch disabled. First prove the old form stalls and its evidence survives, then prove the corrected fixture reaches the next step with the same candidate facts. Only ask the candidate if that trace identifies a specific required fact absent from their profile. A 90/100 readiness claim still requires a frozen cohort with every replacement accounted for. This comparison measures engineering reliability; REA supplies no benchmark for employer acceptance or interview rates.

## Implementation checklist for the next chat

Use this section with the ticket table above. P numbers identify stages. T numbers refer to [implementation tickets T1–T6](LINE-BY-LINE-AUDIT-REPORT.md#prioritized-tickets). They describe the same work from different angles. Deliver a single fix and proof for each shared requirement.

### Before editing

1. Work from D:\Jobscraper-next in PowerShell. Read HANDOFF.md first. Record HEAD, git status and the functions currently called by the gate and drain. Other workers share this checkout. Preserve their changes. Line numbers in the audit refer to fbc8d37 or earlier.
2. Write a checklist in docs/WORKHORSE-RESULTS.md with one row per P1–P8, Q-01, Q-02, GH-01, FORM-01, ATS-10 and COHORT-01. Cross-reference T1–T6 where they share a fix. Record existing passing behavior as such. For each defect record the fixture, observed failure, responsible path, change, exact command, exit status and remaining limitation. Scrub personal data. Keep the historic audits intact.
3. Use temporary SQLite databases, temporary session directories, local form fixtures and a fake employer endpoint that counts dispatches. Inspect entry points before importing them. The old audit includes illustrative drain and gate commands. Do **not** run those commands against shared state or assume a dry-run flag isolates it. Exercise the underlying function using explicit temporary paths. Do not start production workers, alter scheduled tasks, contact employers, clear attempted history or bypass human verification.

### Execution order and acceptance

1. **P6 / T1 — recover a receipt.** Trace runJob cleanup through markApplied and queue selection. Persist dispatch intent before sending. Keep receipt evidence until the applied write commits. Make a write failure visible and leave the requisition ineligible for another send while reconciliation is pending. Inject failure before and after commit, reopen the temporary DB, and process the same receipt twice. Expect one distinct receipt, one fake send and retained evidence on failure.
2. **P5 / T2 — reproduce the stuck form.** Use a local two-step fixture with 25 counted fields and a required textarea invalid after blur. Record step identity and invalid control before/after Next. Also test a fully valid step that advances, a page with no fields, and a timeout with partial progress from another attempt. Require zero dispatch for invalid forms, retained diagnostics on unchanged Next, and no cross-attempt counters. Inspect the runner validation path as well as gate retention. Preserve the original failure even if parking succeeds.
3. **P3 + P7 / T3 — make claims exclusive.** Inspect worker-lock.ts, queue claims, gate selection, drain lock acquisition and park(). Use one canonical requisition and two concurrent fixture workers. Test renewal beyond the previous 12-minute expiry using a controlled clock, stale-owner release, restart and reprocessing without a change in facts. Expect exactly one owner, no deletion of a successor's lock, and no second dispatch. Append the disposition without replacing detailed evidence. Retry a missing answer only when relevant facts change.
4. **P4 + P3 / T6 — distinguish closure from rejection.** Trace tiered-fetcher → liveness-sweeper → gate disposition. Provide fixtures for 410, explicit closure, overqualification, unsupported portal, board root, 503 and timeout. Only confirmed closures can set skipped_closed. For a two-ATS queue, persist counts entering/leaving each filter and check they reconcile. Dry-run must leave queue rows unchanged.
5. **P1 + P2 — prove supply.** Start with tests/pillar-registry-sync.test.ts and intake.ts. Replay the same two-site board snapshot twice, then add an invalid row, stale posting and two same-title postings with distinct requisitions. Verify existing local fields survive, repeat adds zero, distinct postings survive and accepted/duplicate/rejected counts reconcile per ATS. Inspect snapshot freshness before attributing missing jobs to the filler.
6. **P5 / Q-01 — close real question and résumé gaps.** Inspect replay-historical-questions.ts, narrative-composer.ts and verified-edition.ts. Reproduce the observed automation question and a conditional dropdown. Use the grounded draft above only when the prompt fits. Test unsupported voice-AI experience, employer-specific motivation and declarations as negatives. Group repeated wording without merging different choices or employers. Block an unsupported required answer and request the fact once. For résumé routing test a strong role match, a valid master fallback and an invalid master. Extract the selected PDF text, check each experience/project claim against supplied facts, flag repeated opening verbs and unsupported numbers, and verify attachment to the correct widget. An invalid master blocks dispatch.
7. **P8 / T5 — test runtime ownership.** Trace watchdog, supervisor and Cline launch paths. Record configured model and cadence separately from evidence of execution. Use a fake process inventory with two lanes, a shared browser child, an unrelated personal browser, PID reuse and a dead worker. Report owned process count and private bytes without double counting. Leave unrelated processes untouched. Check bounded shutdown and low-memory admission with an active attempt. Do not infer peak memory from a single sample.
8. **Q-02 / T4 — connect one requisition end to end.** After ownership, validation and receipt tests pass, run a local fake-employer workflow for one requisition. Cover stale readiness, unresolved consent, uncertain dispatch, a fresh valid job and repeated confirmation. Expected fake sends respectively 0, 0, 0, 1 and no additional send. Do not use the 175-target launcher to prove single-job behavior.
9. **Regression and handoff.** Run focused tests after each edit. Start with the PowerShell checks below. Add a named fixture test for every uncovered case and record the actual invocation. Run npm test after changing classify.ts or config.ts. Compare archived baseline and candidate reports only when their cohort and mode match. Record unavailable tests as blocked with the precise dependency. No declaration of 90/100 from unit tests, replacement jobs or a changing cohort.

~~~powershell
Set-Location D:\Jobscraper-next
node --import tsx --test tests/pillar-registry-sync.test.ts
node --import tsx --test src/autoapply/worker-lock.test.ts
node --import tsx --test src/resume/verified-edition.test.ts
node --test tests/compare-application-cohorts.test.mjs
~~~

**Completion:** leave code, tests and results together. For each ticket distinguish implemented and passing, already verified, failing, or unverified. Name the first remaining failure and its evidence. If a real candidate fact is indispensable, finish independent tickets first and ask only the exact unanswered question. Do not push changes or claim live success from this implementation pass.

## Required checkpoint after each adapter change — Greenhouse first

This section extends checklist steps 4, 8 and 9. Local tests still use fake dispatch. After proving that real-page validation cannot send an application or modify the shared queue, run a separate real-page, fill-only checkpoint. Do not use the batch launcher. Do not count real submissions as test repetitions.

**GH-01. Find the first Greenhouse loss.** The audited cohorts evaluated no Greenhouse jobs. In scripts/prove-100-jobs.ts, detectAts recognizes greenhouse.io and gh_jid=; the queue scan then applies ATS, URL, quarantine and prior-attempt filters. The live sweep separately excludes some reachable Greenhouse pages before opening a browser (around line 318). This identifies competing explanations. It does not measure which filter removed the user's jobs. From a read-only snapshot, follow ten distinct Greenhouse source requisitions, including employer-domain links when available. Log a redacted row for each: source ATS and requisition ID, normalized URL host, detected adapter, queue status, first exclusion, liveness result, pool position, whether selected, form reached, verified final state, dispatch and receipt. Preserve “eligible but not selected before pool limit” as its own outcome. Check custom-domain detection against authoritative posting metadata, not a company-name guess. Count protected pages separately and hand them to the applicant. Do not weaken protection, eligibility or prior-dispatch guards to increase counts. Fix the first demonstrated wrong transition and replay its exact fixture. Successful intake alone never proves successful submission.

**FORM-01. One-page and multi-step forms.** Determine form shape from the actual requisition. On a single-page form a valid final Submit control can exist without Next or a separate review page. In src/autoapply/runner.ts the submission-disabled branch around line 7822 sets readiness after several checks; the required-listbox inspection catches read failure as false. Test a failed DOM inspection as unknown, a hidden conditional field that becomes required, native and custom validation after blur, a file input with a stale attachment indicator, a still-loading form, and an enabled final button on an invalid form. Require retained values, correct résumé, zero unresolved required controls and enabled final action in the correct form. Record “validated at final Submit” separately from “review page reached.” On a multi-step form verify each transition and detect unchanged Next. Do not click final Submit during a fill-only check.

**ATS-10. Stop feature work and test one adapter at a time.**
1. Start with Greenhouse. Repeat separately for Lever, Ashby, Breezy and Workday (gate defaults). Inventory any other enabled adapters from the current configuration. Workable URLs currently map to Lever in detectAts: label Workable separately, verify adapter compatibility with a fixture and never count a Workable row as Lever proof. List excluded platforms explicitly. The current gate excludes Amazon URLs; do not represent that employer as tested.
2. Freeze ten distinct, open, personally eligible requisitions per supported ATS before running. Prefer relevant early-career engineering roles at the user's target employers where available. Record actual employer, role, geography and requisition; do not broaden eligibility or replace failures silently to reach ten. If fewer exist, report the shortfall. Never repeat an application ten times.
3. Before visiting real forms, prove isolated state, no final click, no Enter-key submission, and no outbound application creation using the fake employer. Account for uploads or autosave that transmit personal data before final Submit. Use an employer-approved test environment or synthetic test fields there when needed; on production do not send personal data merely to complete a test. Record any resulting coverage limit.
4. Process sequentially. At every missing required field identify the widget, exact prompt, required condition and source fact. Fix the responsible reader, answer mapping or writer; run the local failing fixture, then revisit the same requisition if still open. Do not park an ordinary implementation defect and move on. If a truthful candidate fact, consent, login or human verification is required, retain progress and request only that intervention. No guessed declarations, verification bypass or unbounded retries. Continue independent cases while awaiting input.
5. After each adapter, write ten row outcomes (or actual available count) to docs/WORKHORSE-RESULTS.md before proceeding. Include redacted evidence, first failing step, change, retry result and denominator. Report discovered, eligible, form opened, final validated, human action required, still failing, actual sends and verified receipts separately. Zero sends is expected in fill-only mode. Ten validated forms prove only those ten paths. Record remaining blockers before starting the next ATS. For any later genuine application use Q-02 with one intended job and durable duplicate protection; never use a real employer submission to exercise regression tests.

## COHORT-01. Reject comparisons that silently substitute or omit jobs

**When to do this.** Before accepting any ATS-10 before/after claim or 90/100 result. P5 and P6 fixture fixes can proceed independently.

**Reproduced defect.** In scripts/compare-application-cohorts.mjs, cohort() prefers the bare externalJobId over the URL. Give baseline one job on a.invalid and candidate one on b.invalid, both with externalJobId 42 and both outcome flags false. The comparator returns one compared, zero losses and zero gains. All three existing comparator tests pass. Also, two reports that omit the same frozen job cannot be distinguished from a legitimately smaller cohort using result rows alone.

**Implementation and proof.**
1. Inspect src/autoapply/identity.ts and the gate report producer. Carry the source-scoped requisition identity into both manifest and result rows. Confirm scope includes the ATS and employer tenant where IDs can collide. Keep one canonical identity across verified URL aliases. Refuse unresolved identity rather than guessing.
2. Compare both reports against the same immutable manifest, including mode, profile/résumé revision and fixture version. Keep a disposition for every frozen requisition even if replaced, unavailable or never selected. Keep repeated attempts under the same job. Reject an absent, extra, substituted or duplicate requisition as invalid input.
3. Extend tests/compare-application-cohorts.test.mjs. Different tenants sharing ID 42 must fail pairing. Equivalent verified aliases must pair. If both reports omit the same tenth job, comparison must fail. A blocked tenth job with a recorded disposition remains in the denominator. A gain on job B must not cancel a loss on job A. Run node --test tests/compare-application-cohorts.test.mjs and record the exact result.
4. Report comparison validity, regressions and target attainment separately. Ten unchanged failures can pass the no-regression check while achieving 0/10 ready. Historical reports without sufficient provenance may still be inspected, but label their comparisons unverified. Do not rewrite historical records to manufacture a baseline.
## CHROME-01. Verify browser cleanup and measure retained RAM (P8/T5)

The supervisor's Stop-OrphanedAutomationBrowsers accepts generic headless markers when the parent PID is absent. It increments its reaped count after requesting termination with errors silenced. That count does not prove exit. Neither the process count nor the prior low-memory sample proves a leak.

| Subticket | Implementation and test | Pass condition |
|---|---|---|
| C1 Measure before editing | Trace runner.close(), the supervisor reaper and health-and-ram-watchdog.ts. Use a temporary profile and local form. Sample before launch, during filling, after context close and after runner teardown. Record lane, attempt, browser role, PID plus creation time, private bytes and available system RAM. | Deduplicate shared processes. Report roots, renderer/GPU/utility children and unknown owners separately. Redact command lines and profile paths. |
| C2 Exercise cleanup paths | Test success, validation failure, timeout, cancellation, partial launch and human handoff. Run ten sequential local jobs at one lane. Sample after the configured grace period and again after final pool shutdown. | Ended jobs leave no unexpected owned descendants. Warm roots and active handoffs have a documented owner and lifetime. No growth in abandoned contexts. |
| C3 Verify the reaper | Extend scripts/immortal-supervisor.test.ps1 using synthetic inventory and a fake termination function. Test PID reuse, dead parent with live descendants, unrelated headless Chrome, access denied, process already gone and active handoff. Recheck ownership and creation time before acting. | Only positively owned processes can be targeted. Count exit only after verification. Retain diagnostics on failed cleanup. No test targets a personal browser. |
| C4 Compare pressure | Repeat C1–C2 after the fix with identical jobs, lane count and reuse policy. Try two lanes only if admission permits. | Report observed peak private bytes, retained bytes by ended attempt, teardown latency and free system RAM separately. State whether a leak reproduced and how much memory the fix recovered. No second reaper or blanket Chrome termination. |

### Primary references for these tickets

- [Chromium process architecture](https://www.chromium.org/developers/design-documents/multi-process-architecture/) explains why process count differs from lane count.
- [Microsoft Win32_Process](https://learn.microsoft.com/en-us/windows/win32/cimwin32prov/win32-process) documents parent identity and creation time. [PrivateMemorySize64](https://learn.microsoft.com/en-us/dotnet/api/system.diagnostics.process.privatememorysize64) defines private bytes.
- [Playwright browser closure](https://playwright.dev/docs/api/class-browser#browser-close) and [actionability checks](https://playwright.dev/docs/actionability) guide lifecycle and field tests. Check the installed wrapper's behavior.
- [SQLite transactions](https://www.sqlite.org/lang_transaction.html) guide P3/P6 failure tests. A database commit does not include filesystem deletion.
- [Greenhouse Job Board API](https://developers.greenhouse.io/job-board.html) documents posting identity and job questions. Validate hosted form and receipt behavior separately.


## Large-form follow-up, 7 December 2026

The recent four-row evaluated snapshot contains three uncertain prior sends and one empty form. The historical 27-job cohort instead contains 14 validation failures, eight stalls/timeouts, four unchanged transitions and one empty form. Preserve both denominators. A longer deadline can help an advancing form. It cannot repair invalid controls or establish a missing receipt.

| Pillar / subtask | Trigger for further change | Focused regression proof |
|---|---|---|
| P1 Board identity | A trace shows an eligible board disappearing during sync | Replay aliases and two distinct tenants with one overlapping job ID. Check both source and resulting counts against the [Greenhouse board API](https://developers.greenhouse.io/job-board.html). |
| P2 Intake | Supply differs between a dated snapshot and the queue without a recorded reason | Replay the same snapshot twice, then an updated requisition. Require one identity and an attributable update. |
| P3 Ownership | Two workers claim the same eligible job or an uncertain dispatch enters the pool | Race two claims in a temporary database. Preserve the uncertain row through restart. Consult [SQLite transaction semantics](https://www.sqlite.org/lang_transaction.html). |
| P4 Liveness | A temporary failure or policy exclusion becomes closed | Replay HTTP 410, 429 and a fit rejection. Only definitive closure may remove a live job as closed. [HTTP 410](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/410) |
| P5 Advancing large forms | Step cap ends a form while filled count is increasing | Implemented earned time above the default step cap. Replay 58 fields across 290 seconds and an unchanged step with inherited counts. Preserve explicit caps and the idle guard. Collect step duration, size, verified fills and failing timer in a submission-disabled real-form comparison before tuning constants further. |
| P5 Validation | Next leaves the same form visible despite counted fills | Capture visible and native invalid controls, conditional fields, upload state and before/after step identity. Retest the same form plus a passing control. [Playwright actionability](https://playwright.dev/docs/actionability) and [HTML constraint validation](https://developer.mozilla.org/en-US/docs/Web/HTML/Guides/Constraint_validation) |
| P6 Receipt | Runner returns null receipt without a trustworthy dispatch phase | Carry attempted phase and receipt evidence through the single-job adapter. Inject failure before click and after dispatch. Only the former is eligible for ordinary retry. [AWS timeouts and retries](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/) |
| P7 Handhold | Same unanswered or unchanged control re-enters without new facts | Preserve the original attempt, append a reason and require changed evidence for retry. Test restart with identical input and after one approved answer changes. |
| P8 Runtime | Memory admission repeatedly skips eligible candidates | Preserve deferred IDs and measure available RAM plus unique owned private bytes. Compare identical single-lane runs before changing concurrency. Verify deferred jobs can re-enter after pressure clears. [Chromium architecture](https://www.chromium.org/developers/design-documents/multi-process-architecture/) |

Triage by measured losses on a frozen cohort. Ship one responsible-layer correction at a time. Record readiness, false-ready, duplicate dispatch and idle-worker time alongside wall-clock duration. A historical baseline or timer fixture alone cannot establish live throughput.
