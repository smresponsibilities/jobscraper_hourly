# P0 worker admission and uncertain cleanup
The new protocol must not be mixed with old worker processes. Stop all prior
workers before starting the reviewed candidate. This change is not a claim
that an unattended run is production certified.

## Entry points
- Q02 and proof gate: token-owned RAM admission and durable dispatch intents.
- Direct handhold: requires exact queue ID and URL, no prior ambiguous reason
  or existing handhold outcome; claims the row before browser work, uses
  owned RAM admission, and commits observed receipt only through the fenced
  gate receipt writer.
- Handhold drain: exit 75 defers without an attempt; 76 parks an unresolved
  row; 77 stops the batch for unresolved attempt/cleanup/claim settlement.
- Main drain: owned chunk reservation; no extra shared browser root. A timeout
  or unacknowledged browser close stops new work and retains the reservation.
  A confirmed applied counter is incremented only after a successful queue
  update. The 1.4 GiB admission floor is unchanged.
- Legacy overnight marathon: temporarily quarantined at the exported entry,
  including its nominal dry-run. Its old implementation does not establish
  row ownership and can fabricate receipts from a URL or status text. Do not
  remove the guard or launch an old copy as a workaround. The main drain and
  other fenced entry points still require acceptance testing before live use.

## Recovery
A pending intent or retained RAM reservation is a blocker, not a stale file
to delete. Stop and independently inspect the owner process, browser tree,
actual dispatch evidence, and queue row. A dead PID alone proves neither
browser closure nor lack of submission. Keep raw reports private.

A resolved SDK browser-close promise is not equivalent to verified Windows
process-tree shutdown. Exact process birth identity, independent orphan
reconciliation, universally fenced drain writes and supervisor restart policy
remain open P0 work. No new automatic process-kill or reservation-clearing
permission is introduced here.

## Certification
The source-level tests cover handhold identity and cross-worker claim
exclusion. Full fixture, typecheck, native Windows stress and 15–24 h soak
remain mandatory. The private field-gap corpus gate is unchanged; follow
PRIVATE-FIELD-GAP-GATE.md and do not synthesize a pass.

## Process-birth observation and supervisor launch fence

`node --import tsx scripts/inspect-ram-reservations.ts` emits only a redacted
read-only report. It distinguishes same process, reused PID, absent PID and
unknown observation. On Windows the birth identity is UTC process start
ticks; on Linux it is the boot ID plus kernel start ticks. Old records or
failed probes may have no birth identity. None of these classifications
authorizes reservation removal. Browser descendants and pending dispatch
evidence must be independently reconciled.

The watchdog's PID-based automatic reapers are now observation-only.
A process snapshot followed by taskkill is not an OS process-handle fence.
No automatic kill is permitted through those watchdog functions, including
force-cleanup requests. Other legacy cleanup entry points and the runner's
own termination path still need the same review.

The PowerShell immortal supervisor now permits one initial launch per
explicit invocation only when the worker lock, launch marker and RAM
registry permit it and process discovery succeeds. It writes and flushes
`state/autoapply/portal-review/supervisor-launch.pending` before spawning.
It never auto-respawns a live-submit worker, even on exit 0, and never
auto-clears the marker or a stale supervisor lock. It no longer auto-starts
or kills the CAPTCHA sidecar. This is a temporary fail-closed operating mode,
not the final unattended recovery design. Do not remove markers to force
through a launch; review the old worker, descendants, and dispatch evidence.
