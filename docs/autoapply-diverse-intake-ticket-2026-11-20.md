# AP-8: Replenish eligible employer breadth without blocking application lanes

The live fast-ATS queue contained 2,025 Prolific rows but very few other employers.
Raw row counts therefore suppressed replenishment while provider batches had
almost no usable tenant diversity. Under critical RAM pressure, replenishment
was disabled entirely.

Count distinct eligible fast-ATS tenants and companies. Start one background
harvest at a time, including a small serial HTTP-only scan under memory pressure.
Ready application lanes must not await discovery or harvesting. Preserve strict
role/location and duplicate checks, source timestamps, and later application
experience/submission safeguards. Advance the harvest cursor only past boards
actually polled. Verify duplicate-heavy breadth and bounded serial harvesting.

Implemented: depleted breadth starts one shared background task. Critical-memory
passes use at most twelve core HTTP boards, one request at a time and a 45-second
request budget. Healthy passes use four concurrent boards and stop starting work
after two minutes. Broader discovery defers during critical pressure unless
explicitly forced; hourly pillar sync remains active. Source adapter role/location
filters and application preflight experience checks are unchanged.

Verification: three focused tests pass, covering duplicate-heavy breadth,
single-flight serial scanning, existing applied-row preservation, role/location
rejections, cursor continuation and deadline admission. Existing hourly-hunt sync
test passes. A read-only live sample found 6,044 queued rows but only five eligible
fast-ATS employers. Logs: `out/diverse-intake-tests-final.log` and
`out/diverse-intake-existing-sync-tests.log`.
