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
