# AP-12: Preserve the pending verification request window across retries

Read-only live mailbox evidence: a correctly addressed, DKIM-authenticated account
verification message from `otp.workday.com` links to
`jadeglobal.wd5.myworkdayjobs.com`. The existing matcher accepts it with the
original request's start time and rejects it with a fresh retry's start time.
No sender, recipient, path or tenant allowlist relaxation is needed.

The matching Jade checkpoint started at `2026-11-20T06:18:03.572Z`, records a
sign-in dispatch, and remains paused for login review. `authenticationStep`
builds both verification windows from the current `report.startTime`; a resumed
run creates a new start time. An email delivered after the original attempt but
before the retry is therefore invisible to that retry.

Persist the email verification request time before credential submission or
verification resend. Restore it only for the same unresolved application and
candidate. Keep current run timing separate. Preserve authenticated sender,
exact recipient, tenant-bound URL, freshness and consumed-message protections.

Acceptance: after restarting, consume a matching pending verification email
delivered between attempts and return to the application without creating an
account or submitting credentials again. A message predating the persisted
request, for another recipient/tenant, or without authenticated sender evidence
must remain rejected. Do not consume live activation links during diagnosis.

Sanitized evidence: `out/workday-mail-sanitized.json`. No activation link was
opened and no mailbox flags or accounts were changed.

Implemented: `verificationRequestedAt` and a recipient hash are checkpointed before
credential/verification requests. Same-job checkpoint recovery restores that
window without changing the current attempt clock. Legacy recovery uses the old
attempt start only with explicit unresolved credential evidence and no receipt.
Activation message IDs are checkpointed before navigation and restored so a
restart cannot consume the same link again.

Focused verification passes 3/3: a 138-minute-old pending reply activates and
returns to its application without a credential POST; pre-request, wrong-recipient,
wrong-tenant and unauthenticated messages remain rejected; consumed links remain
blocked after checkpoint restart; credential requests persist their new timestamp
before dispatch. Production typecheck passes. Evidence is in
`out/verification-window-proof.log` and `out/verification-window-typecheck.log`.

Live activation was not performed. A tenant that returns to Sign In after
activation still needs a controlled canary to determine whether the existing
credential dispatch guard should allow a new, confirmed post-verification login.
