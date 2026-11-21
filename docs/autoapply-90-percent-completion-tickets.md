# Engineering Roadmap: Reaching 90% Correct Required-Field Completion on Eligible Applications

## Overview & Success Definition

- **Target Goal**: $\ge 90\%$ correct required-field completion on eligible job applications across a fixed multi-ATS evaluation cohort.
- **Success Criteria**: An eligible application reaches the final submission/review step with **every required field correctly filled** and zero blocking validation errors.
- **Cohort Definition**: A fixed cohort of 50–100 distinct job requisitions balanced across primary ATS providers (Workday, SmartRecruiters, Greenhouse, Lever, Ashby). Each requisition is counted exactly once in the denominator.
- **Strict Denominator**: All failure modes—login failures, zero-control renders, adaptive timeouts, validation stalls, and missing profile facts—are counted as failures in the denominator.
- **Safety**: All acceptance evaluations execute with **submission disabled** (`submit: false`). Confirmed submissions from live runs are measured and tracked as a separate operational pillar.

---

## Ticket 1 [P0]: Fix Measurement — Canonical Attempt ID & 100% Required-Field Success Metric

- **Ticket Key**: `AP-MEASURE-01`
- **Priority**: P0 (Blocker)
- **Component**: Telemetry, Reporting & Queue Accounting
- **Files**:
  - `scripts/report-live-status.mjs:41`
  - `scripts/drain-backfill-and-hourly.ts:1377`
  - `src/autoapply/run-history.ts`
  - `src/autoapply/types.ts`

### 1. Evidence
- In an audit of 50 recent runs, 34 reported `"Job timed out or runner closed"`.
- `scripts/report-live-status.mjs:41` currently evaluates:
  ```javascript
  if (Number.isSafeInteger(fields) && fields > 0) { fieldsFilled += fields; filledJobs.add(entry.jobId); }
  ```
  This records a job as `jobsFilled` if even a single field (1/50) was filled, rendering the dashboard metric incapable of validating the 90% full-completion target.
- Multiple duplicate rows are appended to `run-history.jsonl` for a single run attempt when supervisor retries or unmount hooks fire simultaneously.

### 2. Scope & Design
- **Single Canonical Attempt ID**: Generate a deterministic, immutable `attemptId = ${jobId}:${attemptTimestamp}` upon job start. Thread this identifier through `AutoApplyOptions`, `BotRunReport`, `drain-backfill-and-hourly.ts`, and SQLite WAL transactions.
- **Atomic Terminal Recording**: Guard `appendJobRunHistory()` and `queue.sqlite` so that each `attemptId` emits exactly one terminal outcome record (`applied`, `paused_for_review`, `failed`, `skipped`).
- **Binary Completion Metric**: Define `isFullyCompleted` as:
  $$\text{isFullyCompleted} = (\text{fieldsFound} > 0) \land (\text{unmappedRequiredFields} = 0) \land (\text{validationErrors} = 0) \land (\text{reachesReviewStep} = \text{true})$$
  Partial fills (`fieldsFilled > 0` but unmapped required fields remain) must be logged as incomplete.
- **Cohort Accounting**: In `report-live-status.mjs`, deduplicate rows by `jobId` within the evaluation cohort. Track confirmed submissions (`receiptVerified === true`) strictly as an independent metric.
- **Academic Reference**: Apply WorkArena (ICML 2024) task-level acceptance criteria: evaluate end-to-end task success at the final review boundary rather than incremental element counts.

### 3. Exact Verification Steps
1. Unit test `src/autoapply/run-history.test.ts`:
   - Simulate duplicate completion events for a single `attemptId`; verify `run-history.jsonl` appends only 1 row.
   - Simulate a partial fill (`fieldsFilled: 2, unmappedFields: 3`); verify `isFullyCompleted === false`.
   - Simulate a 100% completed form reaching review (`fieldsFilled: 25, unmappedFields: 0`); verify `isFullyCompleted === true`.
2. Run `node scripts/report-live-status.mjs --cohort` on historical records; verify that jobs with single-field fills are no longer counted as successful applications.

### 4. Pass / Fail Criteria
- **Pass**: 100% of reported cohort entries correspond to unique requisitions; `jobsFilled` strictly requires `unmappedRequiredFields === 0`; zero duplicate attempt IDs in `run-history.jsonl`.
- **Fail**: Any duplicate row per attempt ID, or any job with missing required fields counted as completed.

### 5. Benchmark Targets
- **Baseline**: Current dashboard reports false-positive `jobsFilled` rate based on $>0$ fields.
- **Post-Fix Target**: Strict, auditable completion metric accurately distinguishing incomplete vs 100% filled forms across the fixed cohort.

---

## Ticket 2 [P0]: Diagnose Timeouts by Phase — Granular Lifecycle Timings & Active Fill Extension

- **Ticket Key**: `AP-TIMEOUT-02`
- **Priority**: P0 (Blocker)
- **Component**: Watchdog, Runner & Attempt Scheduling
- **Files**:
  - `src/autoapply/watchdog-timer.ts:48`
  - `src/autoapply/runner.ts:4900-5050`
  - `src/autoapply/attempt-deadline.ts`
  - `src/autoapply/types.ts`

### 1. Evidence
- 34 of 50 failed history records terminate with `"Job timed out or runner closed"`.
- Currently, the runner records a single coarse `durationMs`, making it impossible to determine whether time was lost during Chromium startup, login modal transitions, blank DOM renders, slow IMAP OTP polling, or multi-page form filling.
- In `src/autoapply/watchdog-timer.ts:48`:
  ```typescript
  this.allowedTotalMs = Math.min(this.adaptiveHardLimitMs, Math.max(
    this.allowedTotalMs,
    Math.max(this.maxTotalMs, 60_000 + this.observedFields * 6_000) + this.filledFields * 5_000,
    now - this.startedAt + Math.min(this.maxIdleMs, 90_000),
  ));
  ```
  The 5-second per-field credit exists, but long forms stall when intermediate steps fail to heartbeat or when outer attempt wrappers enforce rigid timeouts.

### 2. Scope & Design
- **Structured Phase Timers**: Instrument `BotRunReport` with micro-durations:
  - `setupMs`: Browser launch and context initialization.
  - `navigationMs`: Initial HTTP request to DOM ready.
  - `authMs`: Login/Create Account detection, submission, and OTP polling.
  - `formEntryMs`: Transition from job overview to interactive form (e.g. SmartRecruiters `/oneclick-ui/`, Workday `/apply`).
  - `fillMs`: Active form interaction, combobox selection, and resume upload.
  - `validationMs`: Post-next error detection and healing passes.
  - `lastVerifiedProgress`: Human-readable tag of the last successful interaction (e.g., `filled:personal.email`, `stepped:workday_step_2`).
- **Active Fill Runway Extension**: Verify that each newly filled field resets `lastActivityAt = Date.now()` and extends `allowedTotalMs` by 5,000ms.
- **Boundary Invariants**: Enforce that idle expiry (`maxIdleMs = 90_000` without any progress) and global hard ceiling (`MAX_ADAPTIVE_ATTEMPT_MS = 15 * 60_000`) strictly terminate looping or hung attempts.

### 3. Exact Verification Steps
1. Unit test `src/autoapply/watchdog-timer.test.ts`:
   - Simulate a 50-field form heartbeating every 10 seconds; verify attempt runway extends proportionally and does not abort at 90s.
   - Simulate an idle stall with 0 new fields for 91 seconds; verify immediate `WATCHDOG_IDLE_TIMEOUT`.
   - Simulate a continuous loop exceeding 15 minutes; verify hard cap enforcement.
2. Execute a dry-run canary with phase logging enabled; verify `result.json` contains non-zero durations for each executed phase.

### 4. Pass / Fail Criteria
- **Pass**: Every timeout in `run-history.jsonl` contains the exact phase (`phase: 'fill' | 'auth' | 'entry'`) and `lastVerifiedProgress`. Progressing forms receive incremental runway without hitting false timeouts.
- **Fail**: Generic `"Job timed out"` without phase attribution, or forms with active field progress killed before their idle limit.

### 5. Benchmark Targets
- **Baseline**: 34/50 (68%) opaque timeouts.
- **Post-Fix Target**: $<5\%$ true timeouts across eligible applications; 100% of timeouts attributed to a specific stalled phase.

---

## Ticket 3 [P0]: Recover Zero-Control Forms — Resolve Shadow-DOM Render & Workday Empty Wizard Entry

- **Ticket Key**: `AP-ENTRY-03`
- **Priority**: P0 (Blocker)
- **Component**: ATS Adapters (Workday, SmartRecruiters) & DOM Readiness
- **Files**:
  - `src/autoapply/runner.ts:4960`
  - `src/autoapply/runner.ts:2665-2679`
  - `src/autoapply/runner.ts:508-664`
  - `src/autoapply/widgets.ts`

### 1. Evidence
- SmartRecruiters applications routinely failed with `No controls rendered after 25000ms; reading the page as it is` followed by 0 fields found.
- Workday SPA routing swaps the application wizard through an empty document shell. The gate check evaluates during the blank transition, misclassifies the page as lacking form/login controls, and fails immediately.
- Bot-wall interstitials (DataDome `captcha-delivery.com`, Cloudflare Turnstile) were not prioritized in `waitForRenderedControls`, forcing the runner to wait the full 25s timeout before checking challenge gates.

### 2. Scope & Design
- **Shadow-DOM Control Discovery**: Replace brittle document-root queries with Playwright locator queries (`page.locator('input:not([type="hidden"]), textarea, select, [role="combobox"]').count()`), which automatically pierce open shadow roots of custom Web Components (`<spl-input>`, `<oc-input>`).
- **Immediate Interstitial Fast-Exit**: Include challenge frame selectors (`iframe[src*="captcha-delivery.com"]`, `iframe[src*="challenges.cloudflare.com"]`, `iframe[title*="CAPTCHA" i]`) directly in `waitForRenderedControls`. When a bot-wall is detected, exit the wait loop in $<500\text{ ms}$ and route to challenge handling.
- **Workday SPA Transition Settle**: In `waitForEntryControls()`, wait for either wizard action controls (`applyManually`, `bottom-navigation-next-button`) or auth forms to mount before sampling browser gates.
- **Academic Reference**: Mind2Web (NeurIPS 2023) candidate element filtering: prioritize interactive candidates within active form trees, filtering out transient skeleton shells.

### 3. Exact Verification Steps
1. Run `npx tsx scripts/handhold-failure-canary.ts` against a SmartRecruiters posting (e.g. `autoaply_1794783389970_m770wn`); verify transition to `/oneclick-ui/` detects $\ge 14$ inputs in $<2000\text{ ms}$.
2. Run against a Workday posting during route swap; verify `waitForEntryControls` does not fall through to a blank screen.
3. Test fixture with simulated DataDome interstitial; verify exit in $<500\text{ ms}$ with `reviewKind: 'challenge'`.

### 4. Pass / Fail Criteria
- **Pass**: Zero-control rate on valid open SmartRecruiters and Workday requisitions drops to $0\%$. Interstitial challenges exit with specific reason codes in $<1\text{ s}$.
- **Fail**: 25-second wait timeout expired with 0 controls rendered on a live, accessible job form.

### 5. Benchmark Targets
- **Baseline**: 25,000ms stalls and 0 fields found on SmartRecruiters and Workday blank route transitions.
- **Post-Fix Target**: Form controls discovered within 3,000ms; 0 unnecessary 25s timeouts.

---

## Ticket 4 [P1]: Close Required-Answer Gaps — Widget Replay & Scoped Fact Grounding

- **Ticket Key**: `AP-ANSWERS-04`
- **Priority**: P1 (High)
- **Component**: Dynamic Form Mapping, Answers & Validation Healer
- **Files**:
  - `src/autoapply/answers.ts`
  - `src/autoapply/validation-healer.ts`
  - `src/autoapply/widgets.ts`
  - `src/autoapply/profile.ts`

### 1. Evidence
- Triage report `out/triage-2026-11-20.json` reveals the top 10 form errors:
  1. `BUTTON "Select One Required"` (Workday custom dropdowns)
  2. `Phone Device Type` / `Phone Country Code`
  3. `School or University` / `Degree`
  4. `How Did You Hear About Us?`
  5. `Notice Period` / `Earliest Start Date`
  6. `Disability Status` / `Voluntary Self-Identification`
  7. `Veteran Status`
  8. `Gender / Diversity Demographics`
  9. `Authorized to work in India / US / EU`
  10. `Requires Visa Sponsorship`
- When questions fail to resolve, the runner halts with `Validation or field errors require review`.

### 2. Scope & Design
- **Offline Widget Replay Harness**: Construct `scripts/replay-widget-fixtures.ts` to replay DOM snapshots of failed dropdowns, radio groups, and comboboxes against candidate profile facts without launching a live browser.
- **Hierarchical Fact Grounding**:
  1. *Requisition Override*: Exact matching answers specified for this requisition.
  2. *Employer-Scoped Profile Fact*: Facts specific to the company/domain (e.g. previous employment, specific office preferences).
  3. *Global Canonical Profile Fact*: Normalized answers for legal, demographic, education, and work authorization questions.
  4. *Conservative Fallback*: For non-critical optional fields, skip cleanly. For mandatory unbacked fields, log to `unknown-fields-ledger.json` and pause for review without guessing.
- **Post-Click Validation Healing**: In `validation-healer.ts`, detect native validation banners and aria-invalid flags after clicking `Next`/`Review`. Re-read the specific invalid field, retrieve alternative grounded options, and dispatch change events.

### 3. Exact Verification Steps
1. Replay top 10 triage failure questions through `scripts/replay-widget-fixtures.ts`; verify 100% resolution against candidate profile.
2. Run `npm test` to verify `src/autoapply/answers.test.ts` and `src/autoapply/validation-and-cluster.test.ts`.
3. Execute dry-run canary on FIS Workday (`autoaply_1794846628147_aw1rno`); verify `fieldsFilled` reaches all required questionnaire fields.

### 4. Pass / Fail Criteria
- **Pass**: Top 10 triage dropdown and radio questions achieve 100% match rate; validation healer successfully resolves flagged fields on step review.
- **Fail**: Required field left blank with an unanswered `Select One` dropdown or invalid input flag.

### 5. Benchmark Targets
- **Baseline**: ~28% of multi-step forms paused due to unmapped required fields or validation errors.
- **Post-Fix Target**: $<5\%$ validation pauses on eligible cohort jobs.

---

## Ticket 5 [P1]: Reduce Memory & Latency — Browser Context Isolation & Subprocess Event-Loop Unblocking

- **Ticket Key**: `AP-PERF-05`
- **Priority**: P1 (High)
- **Component**: Infrastructure, Resource Management & Concurrency
- **Files**:
  - `src/autoapply/health-and-ram-watchdog.ts`
  - `src/autoapply/runner.ts:1855-1925`
  - `scripts/sleep-mode.ps1`
  - `src/autoapply/ram-and-pacing.ts`

### 1. Evidence
- Host operates with **7.36 GB total RAM** with frequently $<1.0\text{ GB}$ free physical memory.
- Synchronous child processes (`execSync('powershell -Command "Get-CimInstance..."')`) block the single-threaded Node.js event loop for 800ms–2500ms on every RAM check, stalling Playwright WebSocket frames and causing simulated timeouts.
- Accumulation of Chromium renderer processes and cache directories degrades system responsiveness over multi-hour runs.

### 2. Scope & Design
- **Asynchronous System Telemetry**: Replace all `execSync` PowerShell invocations in the runtime path with non-blocking Node.js APIs (`os.freemem()`, `os.totalmem()`) and async child process spawning (`spawn`).
- **Playwright Context Isolation**:
  - Leverage lightweight `browser.newContext()` per application rather than launching a brand-new browser executable whenever possible.
  - Apply `installRamDietRouteFilter()` to abort loading heavy images, web fonts, video media, and tracking beacons (`sentry`, `datadog`, `doubleclick`).
  - Reference: Playwright browser contexts documentation for memory-efficient multi-page execution.
- **Resource Profiling & Bounded Floor**: Enforce continuous RAM watchdog thresholds:
  - Free RAM $<0.8\text{ GB}$: Force 1 lane, invoke GC, reap zombie browser processes.
  - Daytime mode: Strictly clamped to 1 lane.
  - Overnight sleep mode: Max 2 lanes (1.8–3.5 GB free), max 3 lanes ($>3.5\text{ GB}$ free), hard ceiling = 3 lanes.

### 3. Exact Verification Steps
1. Measure event-loop latency using `perf_hooks.monitorEventLoopDelay()`; verify 99th percentile delay stays $<50\text{ ms}$ during watchdog checks.
2. Run a continuous 20-job sequence on 1 lane; monitor peak browser-tree memory via `Get-Process chrome`; verify memory stays bounded $<1.5\text{ GB}$ total Chromium footprint.
3. Verify zero zombie Chromium processes remain upon application exit.

### 4. Pass / Fail Criteria
- **Pass**: Event loop lag remains $<50\text{ ms}$; zero synchronous PowerShell freezes in worker logs; free RAM remains above 0.8 GB floor; zero zombie Chrome processes.
- **Fail**: Event-loop freeze $>500\text{ ms}$, or browser process tree exceeding 2.0 GB RAM on 1 lane.

### 5. Benchmark Targets
- **Baseline**: 800–2500ms event loop stalls from synchronous CLI calls; RAM pressure dropping below 0.5 GB.
- **Post-Fix Target**: $<50\text{ ms}$ event loop latency; stable 1.2–1.8 GB free physical memory buffer.

---

## Milestone Execution Sequence & Verification Matrix

```
[Phase 1: Measurement & Ground Truth]
       │  AP-MEASURE-01 (Canonical Attempt ID & True 100% Required Metric)
       ▼
[Phase 2: Timeout Elimination & Page Entry]
       │  AP-TIMEOUT-02 (Phase Duration Instrumentation & Active Fill Extension)
       │  AP-ENTRY-03   (SmartRecruiters Web Components & Workday SPA Entry)
       ▼
[Phase 3: Answer Quality & Performance]
       │  AP-ANSWERS-04 (Widget Replay & Scoped Fact Grounding)
       │  AP-PERF-05    (Event-Loop Lag Elimination & RAM Diet)
       ▼
[Final 90% Cohort Acceptance Run]
       50-Job Multi-ATS Fixed Cohort (submit: false)
       Target: >= 45/50 (90%) reach submission review with 100% required fields filled
```
