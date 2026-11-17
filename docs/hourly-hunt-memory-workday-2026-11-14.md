# Hourly hunt, memory and Workday review, 14 November 2026

The hourly `hunt.yml` workflow publishes `jobs.json` on `origin/data`. The drain
imports that snapshot through `syncGitHubActionsPillars`. A read-only audit found
595 queue rows with `hourlySource=github_hunt`. Running the repaired sync fetched
the remote branches and inserted 11 additional rows. This is evidence of queue
ingestion, not evidence of application submission or employer publication time.

Changes:

- Hunt ingestion excludes closed catalogue rows and does not substitute discovery
  timestamps for employer publication dates. Fetch and ingestion errors are logged.
- The fast-launch path checks the remote catalogue every 30 minutes instead of
  parsing it on every batch. Extra 800-board harvesting does not start during
  critical memory pressure. Existing queued jobs and hourly catalogue sync remain
  available. Windows Chrome telemetry counts active browsers while preserving the
  rule that an active application prevents reaping.
- Workday account switching returns immediately so registration logic cannot run
  against the previous panel. Sign-in observes a form dispatch or login request
  instead of retrying merely because the password field remains mounted. The
  submit control belongs to the selected auth panel. Rejected sign-in does not
  create another account, and unconfirmed sign-in does not mark a host verified.
  Request and response listeners are removed after the attempt.
  The runner's second authentication handler was removed because it bypassed
  recorded credential attempts and could try an unrelated fallback password.
  Authentication review cannot fall through into application-form filling.
- Resume compilation reuses the active browser context. Low memory reduces lanes
  rather than silently selecting an old PDF. Missing descriptions or compilation
  failures stop the job instead of attaching an unverified fallback.
- Batch-boundary reload detection includes authentication, memory and hunt-sync
  modules, in addition to the runner. A pending reload prevents starting another
  inter-cycle discovery task.

Verification:

- Four isolated hunt-import, memory-policy and reload tests passed.
- Three captured Workday sign-in/account-switch and active-browser telemetry tests
  passed. The sign-in fixture asserts exactly one form submission while the form
  remains mounted. These are local fixtures, not live tenant authentication.
- Actual PDF/DOCX compilation, single-page PDF checks, matching shared content and
  replacement of an older upload passed in the existing GEN-492 browser fixture.
- Production-only TypeScript checking passed. The full type check still reports
  errors in other test fixtures. The broader GEN-492/493/494 file has two failures
  concerning scheduler expectations and a missing matching candidate profile;
  those checks are not reported as green.

Machine memory remained constrained, approximately 0.5–0.6 GB free during the
audit. Personal applications were not terminated. The CAPTCHA sidecar refused
connections on port 8088; recent runs recorded `solver_unreachable`. No live
Workday success or new employer receipt was established by this review. Existing
ambiguous submission locks and parked rows were preserved.

The old worker was stopped only after its batch completed and a process-tree
check found no remaining application browsers. The existing supervisor started
worker PID 44584, which cleared the stale lock from PID 14704 and acquired its
own lock. This confirms the replacement process started, not that a live
Workday login or submission succeeded.
