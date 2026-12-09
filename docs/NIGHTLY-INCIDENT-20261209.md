# December 9 incident fixes

Baseline: feature branch 1982836f. Based on sanitized Auto-Resume 15-hour report (32 sends, 14 marked applied, 12 gate exits, 18 intent-write locks and 3 receipt-write locks).

- Live proof gate returns explicit DEFERRED exit code 75 for insufficient RAM, no spare shared lanes, empty/starved candidate pool or zero-progress failed cohort. A durable 30-minute cooldown applies to unchanged pool identities (one minute for RAM); new candidate IDs invalidate it. Existing acceptance report is not changed to PASS. A local supervisor that interprets every nonzero exit as a crash must consume exit 75 and the cooldown file; its exact live implementation has not been pushed.
- No new gate job when measured free memory is below 1.4 GiB. This does not make the advisory shared registry atomic and does not throttle all other worker paths.
- Queue connections in gate and Q02 set per-connection busy timeout; Q02 write retries only lock failures, never repeats network submission. No private telemetry or live submissions in tests.
- Removed unsafe repository-profile orphan fallback. Existing legacy heuristic and process identity revalidation still need audit; no broad process killing.
- Local live data remains untouched; actual receipt reconciliation, pool refill with eligible postings, cross-process atomic admission, receipt evidence recovery and independently verified application counts are follow-up work.
