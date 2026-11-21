# SOTA Deterministic Bug Fixes & Resiliency Hardening

**Date**: 2026-11-21  
**Branch**: `codex/autoapply-review-20261113`  
**Target Systems**: `src/autoapply/authentication.ts`, `src/autoapply/tiered-fetcher.ts`, `scripts/drain-backfill-and-hourly.ts`, `src/autoapply/runner.ts`, `src/autoapply/watchdog-timer.ts`, `src/autoapply/widgets.ts`, `src/autoapply/direct-http-submitter.ts`

---

## Executive Summary

Four deterministic, model-free resiliency fixes were deployed across Workday authentication, CXS preflight dispatch, bootstrap checkpointing, and execution watchdog runway. All fixes strictly enforce single-browser concurrency on memory-constrained hosts (7.36 GB RAM), maintain immutable submission receipt verification, preserve duplicate-submission protections, and enforce bounded timeouts across all Playwright locators.

---

## 1. Workday Authentication 4-Part Fix (`src/autoapply/authentication.ts`)

### Root Cause Analysis & Production Evidence
- **NVIDIA / State Street (26s Abort)**: A false positive in `isEmailGate` checked `body.innerText` for `/verify (?:your )?account/i` without checking whether an active password field was present. When Workday displayed account verification hints or headers alongside active Sign-In/Create Account forms, the engine jumped to email verification and failed. Furthermore, the one-shot `findVerification` call aborted after 26s before asynchronous activation emails from Workday could arrive.
- **3M Dual-Panel Misclassification**: Workday rendered both `[data-automation-id="signInContent"]` and `[data-automation-id="createAccountContent"]` in the DOM simultaneously. The classifier relied on `(await signInSubmitButton.count()) === 0` to decide `looksLikeSignup`, which was false because the inactive sign-in form also existed in the DOM, causing Create Account forms to be mishandled as Sign In.
- **Form Submission Hijack**: In `executeSignupFlow`, `document.querySelector('form[data-automation-id="signInForm"]').requestSubmit()` was invoked during signup if both forms existed, incorrectly submitting the Sign In form.
- **3M Unverified Rejection Stalls**: When `loginErrors` was detected for credentials not marked as verified in `CredentialVault`, the system invoked `runWorkdayForgotPasswordFlow` instead of pivoting to Create Account, stalling new tenant onboarding.

### Exact Implementation Details
1. **Email Gate Guard & Polling (`src/autoapply/authentication.ts:251–268`)**:
   - `isEmailGate` entry is strictly conditioned on `hasStrictGate || (passwordCount === 0 && bodyMatches)`.
   - Emits `options.onDiagnostic?.('email_gate_detected')`.
   - Replaced one-shot search with `pollVerification(...)` (configured with `options.verification?.timeoutMs ?? 90_000`, 3s poll interval, and diagnostic heartbeat) allowing activation links to arrive and trigger `activate(...)`.
2. **Dual-Panel Discriminator (`src/autoapply/authentication.ts:458–483`)**:
   - Explicitly evaluates `#authViewTitle` matching `/create\s+(?:an?\s+)?account/i`.
   - When matched, `looksLikeSignup` is set to `true`, and `authScope` is scoped to `createAccountContent` (ignoring inactive `signInContent`).
3. **Scoped Signup Form Submission (`src/autoapply/authentication.ts:415–427`)**:
   - Form submission is strictly scoped to `createAccountSubmitButton?.closest('form')` invoking `requestSubmit(btn)` and never queries `signInForm`.
4. **Unverified Rejection Pivot (`src/autoapply/authentication.ts:705–715`)**:
   - In `loginErrors` handler, checks `isTenantCredentialVerified(tenant, currentHost, vault)`.
   - If `!verified`: clicks `createAccountLink`, deletes `'signin'` from `submittedCredentials`, emits `signin_rejected_switched_to_create_account`, and returns `'progress'`. Only runs password reset flow when verified.

---

## 2. Workday CXS Fast-Preflight `/apply` Strip & 503 Maintenance Defer

### Root Cause Analysis & Production Evidence
- **Truncated CXS URLs**: Job postings provided with trailing `/apply` (e.g., `.../Oracle-Plsql-Engineer_JR0310299-1/apply`) constructed invalid CXS endpoints (e.g., `/wday/cxs/.../apply`), resulting in 404s and falling back to 40-second headless Chrome browser launches.
- **Workday Cluster Outages (503/502)**: Workday scheduled maintenance pages and 503 responses triggered full browser retries, wasting RAM and failing downstream.
- **Closed Postings**: Postings with `canApply: false`, `open: false`, or error codes launched full browsers before failing.

### Exact Implementation Details
1. **URL Sanitization (`src/autoapply/tiered-fetcher.ts:331–342`)**:
   - Strips trailing `/apply(?:\/.*)?$` from job path before building `${parsedUrl.origin}/wday/cxs/${tenant}/${site}/${cleanRest}`.
2. **503 & Maintenance Handling (`src/autoapply/tiered-fetcher.ts:364–395`)**:
   - Detects HTTP 503, 502, URLs containing `maintenance-page`, or maintenance text in body. Returns `{ status: 'retry', reason: 'service_temporarily_unavailable', httpStatus: response.status }`.
   - Detects `canApply === false`, `open === false`, or `errorCode`, returning `{ status: 'skipped', reason: 'job_closed', httpStatus: response.status }`.
3. **Queue Deferral (`scripts/drain-backfill-and-hourly.ts:991–1001`)**:
   - Records cluster outcome `recordClusterOutcome(job.jobUrl, '503', hostHealthPath)` and leaves job deferred in queue without spawning Chrome.
   - Updated `src/autoapply/session-pool.ts` to recognize `'503'` outcomes.

---

## 3. Pre-Browser Bootstrap Checkpoint (`scripts/drain-backfill-and-hourly.ts`)

### Root Cause Analysis & Production Evidence
- If a runner crashed or timed out during Chrome initialization (e.g. 0-ms attempt deadline, Windows EPERM, or OOM before `childRunner.run` initialized its checkpoint), reconciliation found no `checkpoint.json` on disk.
- This misclassified the failure as `paused_for_review: missing checkpoint`, halting automated processing on healthy jobs.

### Exact Implementation Details
1. **Bootstrap Write (`scripts/drain-backfill-and-hourly.ts:1218+`)**:
   - Immediately after `queue.markApplying(job.id, attemptId)` and prior to browser launch, writes an initial bootstrap checkpoint:
     `{ applicationUrl: job.jobUrl, jobId: job.id, phase: 'bootstrap', report: { url: job.jobUrl, status: 'applying', submissionAttempted: false, fieldsFound: 0, fieldsFilled: 0, startTime: jobStartedAt, logs: [] } }`.
2. **Submission Protection Invariant**:
   - Preserves existing checkpoints if `submissionAttempted === true` or verified receipts are present.
   - Proves under `src/autoapply/attempt-deadline.test.ts` that startup aborts evaluate to `status: 'failed'` (`safe to retry`) rather than `paused_for_review`.

---

## 4. Bounded Locators & Active Watchdog Runway (`src/autoapply/runner.ts`, `src/autoapply/watchdog-timer.ts`, `src/autoapply/widgets.ts`, `src/autoapply/direct-http-submitter.ts`)

### Root Cause Analysis & Production Evidence
- **FIS Workday Step 3 & SmartRecruiters Step 1 (Endeavor/Trane)**: Multi-field and shadow DOM forms (`spl-input`, `oc-input`) experienced 30s-90s Playwright locator timeouts on nested dropdowns and slow field fills.
- **Idle Watchdog Disconnect**: `JobActivityWatchdog` only matched `filled_` progress, ignoring `field_` discovery and `widget_fill` attempts. As a result, active forms filling many fields exceeded the 90s idle limit.
- **PII Hardcoding**: `direct-http-submitter.ts:73` hardcoded `"Shivam_Mahajan_Resume.pdf"` instead of dynamically resolving the candidate resume file name.

### Exact Implementation Details
1. **Watchdog Runway Extension (`src/autoapply/watchdog-timer.ts:14–38, 76–80`)**:
   - Heartbeat pattern updated to match `field_` and `widget_fill`.
   - `getEffectiveMaxIdleMs()` dynamically extends idle runway to 120,000ms once `filledFields > 0` (preserves 90,000ms before any fields filled; preserves 15-minute global hard ceiling).
2. **Bounded Selector Execution (`src/autoapply/runner.ts`, `src/autoapply/widgets.ts`)**:
   - SmartRecruiters navigation & form-entry bounded to `<= 8_000ms`.
   - Workday widget fill attempts bounded to `<= 5_000ms`.
   - Widget dropdown clicks bounded to `<= 3_000ms`.
   - Activity recorded on `distill_form_step_complete`, widget fills, resume uploads, and `/oneclick-ui/` navigation.
3. **PII Sanitization (`src/autoapply/direct-http-submitter.ts:77`)**:
   - Uses `path.basename(resumePdfPath).replace(/[^a-zA-Z0-9._-]/g, '_') || 'Resume.pdf'`.

---

## Verification & Invariant Audit

| Check | Requirement | Result |
|---|---|---|
| **RAM Budget** | Host 7.36 GB RAM, max 1 browser concurrent | Verified |
| **Model Free** | 0 LLM calls, 100% deterministic logic | Verified |
| **Receipt Integrity** | No weakening of submission receipts or duplicate protection | Verified |
| **Timeout Bounds** | All locators and operations bounded | Verified |
| **Type Check** | `tsc -p tsconfig.build.json --noEmit` clean | Passed |
| **Security/PII** | `scripts/sanitize-for-git-push.ts` clean | Passed |
