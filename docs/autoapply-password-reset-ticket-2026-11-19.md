# AP-3: Recover rejected Workday credentials through verified password reset

The Workday reset helper requests verification mail without the password-reset
purpose, so the mailbox deliberately excludes the expected message. It also
reports success after an unchecked click and uses `adopt`, which cannot replace
an existing credential. HTTP login rejection exits before reaching recovery.

Reuse the vault's pending recovery and confirmation methods. Request at most one
reset while recovery is pending, accept only fresh tenant-bound reset mail, and
replace the saved credential only after an explicit reset-success message.
Missing mailbox, rejected reset, and ambiguous completion must retain the previous
credential. Preserve the application and credential duplicate-dispatch guards.

Verify successful reset and return to the application, rejected reset without
vault replacement, missing mailbox without requests, and pending recovery without
another reset request. Prefer a trusted pointer for Workday sign-in; never retry
after an ambiguous dispatch.
