# December 9 incident fixes

Baseline: feature branch 1982836f. Based on sanitized Auto-Resume 15-hour report (32 sends, 14 marked applied, 12 gate exits, 18 intent-write locks and 3 receipt-write locks).

- Live proof gate returns explicit DEFERRED exit code 75 for insufficient RAM, no spare shared lanes, empty/starved candidate pool or zero-progress failed cohort. A durable 30-minute cooldown applies to unchanged pool identities (one minute for RAM); new candidate IDs invalidate it. Existing acceptance report is not changed to PASS. A local supervisor that interprets every nonzero exit as a crash must consume exit 75 and the cooldown file; its exact live implementation has not been pushed.
- No new gate job when measured free memory is below 1.4 GiB. This does not make the advisory shared registry atomic and does not throttle all other worker paths.
- Queue connections in gate and Q02 set per-connection busy timeout; Q02 write retries only lock failures, never repeats network submission. No private telemetry or live submissions in tests.
- Removed unsafe repository-profile orphan fallback. Existing legacy heuristic and process identity revalidation still need audit; no broad process killing.
- Local live data remains untouched; actual receipt reconciliation, pool refill with eligible postings, cross-process atomic admission, receipt evidence recovery and independently verified application counts are follow-up work.

## CI follow-up

The focused incident, Q02 and gate receipt fixtures reached the subsequent production typecheck in run 48277906827. Production typecheck exposed three unsafe array-index accesses in saved behavioral answers; these now use a checked first element. The separate full `tsc --noEmit` workflow reported 156 additional test-file diagnostics. Do not suppress the full check or weaken types to obtain a pass. Full test fixture repair remains necessary.

## Read-only uncertain-dispatch audit

Run locally with `node --import tsx scripts/audit-dispatch-evidence.ts` (optional positional DB and fresh output path). This scans the full queue, not just rows marked submitted, includes durable Q02 intent markers, reports hashed row IDs and does not export profile, URLs, messages, tokens or receipts. A recorded receipt is only a review candidate. A status string or form disappearance is not independent proof. No queue writes or applications are made. Actual employer or independently matched email receipt reconciliation remains local; do not replay ambiguous requests. The previous reconciliation script's broad substring inference is not a verification authority.

## Atomic tracked-worker memory admission

The JSON registry's updated writers coordinate with a short SQLite transaction; gate, drain and marathon reserve fixed lane counts before browser work and release at chunk boundaries. A full or corrupt registry defers new work, and live PID records never expire just because they are old. All three updated worker processes must be restarted together; mixed-version workers and unregistered direct handhold paths are not covered. The reservation controls browser lane counts, not actual per-process memory; real Windows concurrency and low-RAM tests remain required.

## December 9 follow-up

Both the PowerShell supervisor and TypeScript orphan selector now require a registered dead owner rather than a path or unknown token. The overnight startup script no longer indiscriminately terminates browser processes. Legacy unregistered browsers require manual review; do not assume zero leaked browsers. The separate local gate watchdog still needs exit-75 integration. Browser ownership changes do not make mixed-version processes safe.

## Q02 and benchmark hardening

The Q02 single-job launcher reserves one shared lane before opening a browser or writing dispatch intent. Exit 75 defers without advancing submit-100's distinct-row count. Legacy batch submission is routed through Q02 with explicit live authorization, no history deletion or synthesized receipts. Intent writes refuse owned or terminal rows; receipt and rollback writes are fenced to the unique Q02 intent and unowned row. This is not a universal lease protocol: other writers must be audited before claiming complete cross-worker fencing. Missing network observation is unknown rather than zero. The field-gap benchmark rejects empty corpora and requires the original frozen corpus hash and counts; the 91% live benchmark remains blocked until that corpus is provided privately on the local machine. No synthetic corpus is substituted.

## RAM ownership fencing follow-up

Legacy registrations cannot replace an ID owned by a different PID. Release requires the matching PID (defaults to the calling process), and duplicate registry IDs fail closed. This protects against stale cross-worker release but does not establish process birth identity or permit mixed old/new worker versions. Existing live reservations are not removed by unrelated callers.
