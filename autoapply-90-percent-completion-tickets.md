# Engineering Roadmap: 90% Correct Required-Field Completion on Eligible Applications
Saved to repository documentation at autoapply-90-percent-completion-tickets.md. Ready for direct copy-paste into Neon.

## Target Definition & Measurement Invariants
- **Goal**: $\ge 90\%$ correct required-field completion on eligible job applications across a fixed multi-ATS evaluation cohort.
- **Completion Definition**: An application reaches the final submission/review step with every required field correctly filled and zero blocking validation errors.
- **Fixed Cohort**: A fixed cohort of 50–100 distinct job requisitions with balanced representation across primary ATS providers (Workday, SmartRecruiters, Greenhouse, Lever, Ashby).
- **Strict Denominator**: Each unique requisition in the cohort counts once. Denominator explicitly includes login failures, zero-control renders, adaptive timeouts, validation errors, and missing-fact skips.
- **Confirmed Submissions**: Tracked separately via verifiable employer receipts (`receiptVerified === true`).
- **Safety Standard**: All evaluation runs and acceptance checks execute with submission disabled (`submit: false`).

---

## Ticket 1 [P0]: Fix Measurement — Canonical Attempt ID & 100% Required-Field Metric
- **Key**: `AP-MEASURE-01`
- **Priority**: P0 (Blocker)
- **Component**: Telemetry, Reporting & Queue Accounting
- **Files**:
  - `scripts/report-live-status.mjs:41`
  - `scripts/drain-backfill-and-hourly.ts:1377`
  - `src/autoapply/run-history.ts`
  - `src/autoapply/types.ts`
- **Reference**: [WorkArena (ICML 2024)](https://proceedings.mlr.press/v235/drouin24a.html) — Task-level acceptance testing over incremental element counts.

### Evidence
- In an audit of 50 recent run history rows, 34 reported "Job timed out or runner closed".
- Some history entries duplicate the same attempt due to uncoordinated retries and event logging.
- `scripts/report-live-status.mjs:41` evaluates:
  ```javascript
  if (Number.isSafeInteger(fields) && fields > 0) { fieldsFilled += fields; filledJobs.add(entry.jobId); }
  ```
  A job with only 1 of 40 required fields filled is falsely counted as `jobsFilled`, preventing verification of the 90% target.

### Scope
- **Deterministic Attempt ID**: Generate a single `attemptId = ${jobId}:${attemptTimestamp}` at job checkout. Pass it through runner, supervisor, and SQLite WAL transactions.
- **Terminal Outcome Deduplication**: Guarantee exactly one terminal outcome write per attempt in WAL SQLite and `run-history.jsonl`.
- **True Required-Field Completion Metric**:
  $$\text{isFullyCompleted} = (\text{fieldsFound} > 0) \land (\text{unmappedRequiredFields} = 0) \land (\text{validationErrors} = 0) \land (\text{reachesReviewStep} = \text{true})$$
  Partial fills increment field counters for diagnostic telemetry but do not count toward cohort completion.
- **Cohort Accounting**: Deduplicate by requisition in `report-live-status.mjs`. Confirmed submissions are recorded strictly when `receiptVerified === true`.

### Exact Verification Steps
1. In `src/autoapply/run-history.test.ts`, simulate duplicate events emitted for the same attempt ID; verify that `run-history.jsonl` contains only 1 deduplicated entry.
2. In `scripts/report-live-status.test.mjs`, simulate 3 applications: (A) 1 field filled out of 20 required, (B) 25 fields filled with 0 unmapped required fields at review, (C) 0 fields filled due to timeout. Verify that only (B) increments `jobsFilled` and the calculated cohort rate is 1/3 (33.3%).
3. Run `node scripts/report-live-status.mjs --cohort` against historical logs to prove false positives are eliminated.

### Pass / Fail Criteria
- **Pass**: 100% of reported cohort items map to unique requisitions; `jobsFilled` strictly requires `unmappedRequiredFields === 0`; zero duplicate attempt rows.
- **Fail**: Any duplicate row per attempt, or any partially-filled form classified as a completed application.

### Baseline vs Post-Fix Result
- **Baseline**: Current dashboard reports inflated `jobsFilled` counts based on $>0$ fields filled.
- **Post-Fix Target**: Strict binary completion rate correctly reflecting verified ready-to-submit forms across the fixed cohort.

---

## Ticket 2 [P0]: Diagnose Timeouts by Phase — Structured Phase Timers & Active Fill Extension
- **Key**: `AP-TIMEOUT-02`
- **Priority**: P0 (Blocker)
- **Component**: Watchdog, Runner & Attempt Scheduling
- **Files**:
  - `src/autoapply/watchdog-timer.ts:48`
  - `src/autoapply/runner.ts:4900-5050`
  - `src/autoapply/attempt-deadline.ts`
  - `src/autoapply/types.ts`

### Evidence
- 34 of 50 recent failed runs collapsed into a single generic status: "Job timed out or runner closed".
- The runner reports a single aggregated `durationMs`, making it impossible to determine whether time was lost during Chromium startup, login modal transitions, blank DOM renders, slow IMAP OTP polling, or multi-page form filling.
- In `src/autoapply/watchdog-timer.ts:48`:
  ```typescript
  Math.max(this.maxTotalMs, 60_000 + this.observedFields * 6_000) + this.filledFields * 5_000
  ```
  The 5-second per-field credit is defined, but outer attempt wrappers and missing heartbeats during page transitions cause progressing forms to be aborted before receiving their earned runway.

### Scope
- **Phase Duration Telemetry**: Record micro-timings in `BotRunReport`:
  - `setupMs`: Chromium launch, profile lock acquisition, and CDP attachment.
  - `navigationMs`: Initial page navigation to DOM loaded.
  - `authMs`: Login/Create Account modal detection, credential entry, and OTP polling.
  - `formEntryMs`: Transitioning from overview to interactive form (e.g. SmartRecruiters `/oneclick-ui/`, Workday `/apply`).
  - `fillMs`: Active form interaction, combobox selection, and resume parsing.
  - `validationMs`: Post-next error detection and healing passes.
  - `lastVerifiedProgress`: Human-readable identifier of the last successful interaction (e.g., `filled:personal.email`, `stepped:workday_step_2`).
- **Watchdog Fill Extension Enforcement**: Ensure that every newly filled field resets `lastActivityAt = Date.now()` and grants 5,000ms additional total ceiling.
- **Boundary Guards**: Preserve the 90-second idle stall cutoff (`maxIdleMs = 90_000`) and the global 15-minute attempt ceiling (`MAX_ADAPTIVE_ATTEMPT_MS = 15 * 60_000`).

### Exact Verification Steps
1. In `src/autoapply/watchdog-timer.test.ts`, mock a 40-field multi-page application heartbeating every 8 seconds; verify `watchdog.remainingMs()` dynamically increases and allows the run to complete past 180s.
2. Simulate an idle form with 0 fields filled for 91 seconds; verify immediate termination with `WATCHDOG_IDLE_TIMEOUT`.
3. Simulate an endless loop; verify strict termination at the 15-minute hard limit.
4. Run `scripts/handhold-failure-canary.ts` on a Workday multi-step job; verify the resulting report contains populated phase durations (`setupMs`, `authMs`, `fillMs`).

### Pass / Fail Criteria
- **Pass**: 100% of timeouts in `run-history.jsonl` state the exact phase of failure and `lastVerifiedProgress`; actively progressing forms are never killed before idle expiration.
- **Fail**: Opaque "Job timed out" without phase attribution; or forms with active field progress terminated prematurely.

### Baseline vs Post-Fix Result
- **Baseline**: 34/50 (68%) opaque timeouts with zero phase-level visibility.
- **Post-Fix Target**: $<5\%$ timeouts across the eligible cohort; 100% of timeouts attributed to a distinct lifecycle phase.

---

## Ticket 3 [P0]: Recover Zero-Control Forms — Shadow-DOM Detection & Workday Empty Wizard Entry
- **Key**: `AP-ENTRY-03`
- **Priority**: P0 (Blocker)
- **Component**: ATS Adapters (Workday, SmartRecruiters) & DOM Readiness
- **Files**:
  - `src/autoapply/runner.ts:4960`
  - `src/autoapply/runner.ts:2665-2679`
  - `src/autoapply/runner.ts:508-664`
  - `src/autoapply/widgets.ts`
- **Reference**: [Mind2Web (NeurIPS 2023)](https://proceedings.neurips.cc/paper_files/paper/2023/hash/5950bf290a1570ea401bf98882128160-Abstract-Datasets_and_Benchmarks.html) — Relevant DOM candidate extraction over empty container shells.

### Evidence
- SmartRecruiters applications frequently waited the full 25s render timeout (No controls rendered after 25000ms) and failed with 0 fields found.
- SmartRecruiters `/oneclick-ui/` encapsulates interactive inputs (`<input>`, `<select>`) within Web Component shadow roots (`<spl-input>`, `<oc-input>`).
- Workday SPA routing swaps the application wizard through an empty document shell. Sampling gates mid-swap caused the runner to see a blank document and misdiagnose missing submit controls.
- Bot-wall challenge iframes (DataDome `captcha-delivery.com`, Cloudflare Turnstile) were omitted from `waitForRenderedControls`, delaying detection by 25s.

### Scope
- **Shadow-DOM Native Piercing**: Replace brittle `page.evaluate()` document queries with Playwright locators (`page.locator('input:not([type="hidden"]), textarea, select, [role="combobox"]').count()`), which automatically pierce open shadow roots of custom Web Components.
- **Challenge Interstitial Fast-Exit**: Add challenge frame selectors (`iframe[src*="captcha-delivery.com"]`, `iframe[src*="challenges.cloudflare.com"]`, `iframe[title*="CAPTCHA" i]`) directly to `waitForRenderedControls()`. When intercepted, exit in $<500\text{ ms}$ with `reviewKind: 'challenge'`.
- **Workday SPA Transition Settle**: In `waitForEntryControls()`, wait for wizard action buttons (`applyManually`, `bottom-navigation-next-button`) or auth forms to paint before sampling gates.
- **Direct Route Transition**: For SmartRecruiters, resolve API publication UUIDs and directly navigate to `/oneclick-ui/` while preserving Referer headers.

### Exact Verification Steps
1. Execute `scripts/handhold-failure-canary.ts` against a SmartRecruiters requisition (`autoaply_1794783389970_m770wn`); verify that $\ge 14$ shadow-root inputs are detected within 2,000ms and filled cleanly.
2. Execute canary against a Workday posting during route swap; verify `waitForEntryControls()` settles on wizard controls without reading empty shells.
3. Test a mock DataDome interstitial; verify detection and exit in $<500\text{ ms}$.

### Pass / Fail Criteria
- **Pass**: Zero-control failure rate on open SmartRecruiters and Workday requisitions drops to $0\%$; challenge pages exit with dedicated reason codes in $<1\text{ s}$.
- **Fail**: 25-second wait timeout expired with 0 controls detected on an accessible job page.

### Baseline vs Post-Fix Result
- **Baseline**: 25,000ms stalls and 0 fields found on SmartRecruiters and Workday blank transitions.
- **Post-Fix Target**: Form controls discovered within 3,000ms; 0 unnecessary 25s timeouts.

---

## Ticket 4 [P1]: Close Required-Answer Gaps — Widget Replay & Scoped Profile Fact Grounding
- **Key**: `AP-ANSWERS-04`
- **Priority**: P1 (High)
- **Component**: Dynamic Form Mapping, Answers & Validation Healer
- **Files**:
  - `src/autoapply/answers.ts`
  - `src/autoapply/validation-healer.ts`
  - `src/autoapply/widgets.ts`
  - `src/autoapply/profile.ts`

### Evidence
- Checkpoint analysis and `out/triage-2026-11-20.json` show that unmapped required questions cause forms to halt before review:
  - BUTTON "Select One Required" (Workday custom dropdowns)
  - Phone Device Type / Phone Country Code
  - School or University / Degree
  - How Did You Hear About Us?
  - Notice Period / Earliest Start Date
  - Disability Status / Voluntary Self-Identification
  - Veteran Status
  - Gender / Diversity Demographics
  - Authorized to work in India / US / EU
  - Requires Visa Sponsorship
- Forms pause with "Validation or field errors require review" when questions cannot be answered.

### Scope
- **Offline Widget Replay Harness**: Build `scripts/replay-widget-fixtures.ts` to replay DOM snapshots of failed select, combobox, and radio elements against candidate profile facts without live browser execution.
- **Hierarchical Fact Grounding**:
  - Requisition Override: Explicit answer specified for the job.
  - Employer-Scoped Fact: Company-specific facts (e.g. previous employment, office preference).
  - Global Canonical Profile Fact: Normalized legal, demographic, education, and work authorization answers.
  - Conservative Fallback: For mandatory unbacked fields, log to `unknown-fields-ledger.json` and pause cleanly without guessing.
- **Post-Click Validation Healing**: In `validation-healer.ts`, detect native validation banners and `[aria-invalid="true"]` flags following a Next/Review click. Read the specific error text, match alternative grounded options, and dispatch change events.

### Exact Verification Steps
1. Replay the top 10 triage questions through `scripts/replay-widget-fixtures.ts`; verify 100% resolution against candidate profile.
2. Run `npm test` to verify `src/autoapply/answers.test.ts` and `src/autoapply/validation-and-cluster.test.ts`.
3. Execute dry-run canary on a Workday multi-step form (e.g. FIS `autoaply_1794846628147_aw1rno`); verify traversal across 4 steps and that all required questionnaire dropdowns are filled.

### Pass / Fail Criteria
- **Pass**: Top 10 triage questions resolve with 100% accuracy; validation healer successfully recovers invalid fields on step review.
- **Fail**: Any required field left unselected or flagged invalid by page validation scripts.

### Baseline vs Post-Fix Result
- **Baseline**: ~28% of multi-step forms paused due to unmapped required fields or validation errors.
- **Post-Fix Target**: $<5\%$ validation pauses on eligible cohort applications.

---

## Ticket 5 [P1]: Reduce Memory & Latency — Browser Context Isolation & Subprocess Event-Loop Unblocking
- **Key**: `AP-PERF-05`
- **Priority**: P1 (High)
- **Component**: Infrastructure, Resource Management & Concurrency
- **Files**:
  - `src/autoapply/health-and-ram-watchdog.ts`
  - `src/autoapply/runner.ts:1855-1925`
  - `scripts/sleep-mode.ps1`
  - `src/autoapply/ram-and-pacing.ts`
- **References**:
  - [Node.js Child Processes](https://nodejs.org/api/child_process.html#synchronous-process-creation) — Synchronous subprocesses block the event loop.
  - [Playwright Browser Contexts](https://playwright.dev/docs/browser-contexts) — Fast multi-page isolation and cleanup.

### Evidence
- The host operates with 7.36 GB total RAM with frequently $<1.0\text{ GB}$ free physical memory.
- Synchronous child processes (`execSync('powershell.exe -Command "Get-CimInstance..."')`) block the single-threaded Node.js event loop for 800ms–2500ms on every RAM check, stalling Playwright WebSocket frames and causing simulated timeouts.
- Accumulation of Chromium renderer processes and cache directories degrades system responsiveness over multi-hour runs.

### Scope
- **Asynchronous System Telemetry**: Replace all `execSync` PowerShell invocations in the runtime loop with non-blocking Node.js APIs (`os.freemem()`, `os.totalmem()`) and async child process spawning (`spawn`).
- **Playwright Context Isolation**:
  - Reuse browser instances across jobs using lightweight `browser.newContext()` rather than repeatedly launching browser executables.
  - Apply `installRamDietRouteFilter()` to block heavy images, fonts, media, and third-party trackers (sentry, datadog, doubleclick).
- **Watchdog Lane Guardrails**:
  - Free RAM $<0.8\text{ GB}$: Clamp to 1 lane, invoke GC, reap zombie browser processes.
  - Daytime mode: Strictly clamped to 1 lane.
  - Overnight sleep mode: Max 2 lanes (1.8–3.5 GB free), max 3 lanes (>3.5 GB free), hard ceiling = 3 lanes.

### Exact Verification Steps
1. Measure event-loop latency using `perf_hooks.monitorEventLoopDelay()`; verify 99th percentile delay stays $<50\text{ ms}$ during watchdog checks.
2. Run a continuous 20-job sequence on 1 lane; monitor peak browser-tree memory via `Get-Process chrome`; verify memory stays bounded $<1.5\text{ GB}$ total Chromium footprint.
3. Verify zero zombie Chromium processes remain upon application exit.

### Pass / Fail Criteria
- **Pass**: Event loop lag remains $<50\text{ ms}$; zero synchronous PowerShell freezes in worker logs; free RAM remains above 0.8 GB floor; zero zombie Chrome processes.
- **Fail**: Event-loop freeze $>500\text{ ms}$, or browser process tree exceeding 2.0 GB RAM on 1 lane.

### Baseline vs Post-Fix Result
- **Baseline**: 800–2500ms event loop stalls from synchronous CLI calls; RAM pressure dropping below 0.5 GB.
- **Post-Fix Target**: $<50\text{ ms}$ event loop latency; stable 1.2–1.8 GB free physical memory buffer.

---

## Milestone Execution Sequence & 90% Cohort Acceptance Test

```
[Phase 1: Measurement & Ground Truth]
│ AP-MEASURE-01 (Canonical Attempt ID & True 100% Required Metric)
▼
[Phase 2: Timeout Elimination & Page Entry]
│ AP-TIMEOUT-02 (Phase Duration Instrumentation & Active Fill Extension)
│ AP-ENTRY-03 (SmartRecruiters Web Components & Workday SPA Entry)
▼
[Phase 3: Answer Quality & Performance]
│ AP-ANSWERS-04 (Widget Replay & Scoped Fact Grounding)
│ AP-PERF-05 (Event-Loop Lag Elimination & RAM Diet)
▼
[Final 90% Cohort Acceptance Run]
50-Job Multi-ATS Fixed Cohort (submit: false)
Target: >= 45/50 (90%) reach submission review with 100% required fields filled
```
