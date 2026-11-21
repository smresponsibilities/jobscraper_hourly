# AP-11: Re-enter empty Workday application shells after authentication

The latest Amgen checkpoint remains on `/apply/applyManually` with zero fields.
Logs show authentication followed by no login gate, but no application form.
The runner invokes the Workday entry routine only before authentication; its
zero-field recovery does not reuse that routine's posting/chooser fallback.

Reuse the existing entry routine once during zero-field recovery. Preserve the
existing one-recovery guard, credential dispatch guards and submission checks.
Verify a Workday posting/chooser fixture reaches editable application controls
without clicking a submission control.
