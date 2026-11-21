# Autoapply throughput and memory tickets

## AP-1: Release provider slots between attempts

Evidence: `runLane` reserves a RAM slot for an entire provider batch. With one
recommended lane, eight Workday jobs can each consume a five-minute timeout while
SmartRecruiters waits. The live log showed repeated zero-field Workday login gates
after Greenhouse jobs deferred for host cooldown.

Acceptance: waiting providers get the next available slot after one attempt;
concurrency never exceeds the current RAM recommendation; stopping removes pending
requests; existing per-provider ordering, deadlines, receipt checks and cooldowns
remain unchanged.

## AP-2: Release idle browsers before yielding scarce RAM

Evidence: each provider retains its parent browser until the entire lane finishes.
Keeping a browser while waiting for another RAM slot defeats the slot budget.
The live worker had five browser roots despite a one-lane RAM recommendation.

Acceptance: a lane closes its browser before releasing a slot when another
provider waits or RAM capacity shrinks. A lone provider may reuse its browser.
Application contexts still close after every attempt; personal browser processes
and persisted application evidence remain untouched.

## AP-4: Start attempts without duplicate serial API preflight

Evidence: candidate selection awaited an API request for every candidate before
starting any provider, then `processSingleJob` repeated the same check. Twenty
slow requests could delay every lane by 100 seconds; replacements could extend
that delay. The live worker produced no attempt logs during this preparation.

Acceptance: API preflight remains inside each attempt deadline and before browser
setup. Candidate selection performs no network preflight. Eligibility scans yield
every 100 rows so stop requests and memory sampling remain responsive. Phase
timings identify queue loading separately from eligibility and browser work.

## AP-5: Load only the queue state needed by the drain

Evidence: live selection loaded 30,089 payloads in 20.6 seconds to retain 6,055
queued jobs. Terminal job payloads remain in the queue manager cache after this
full scan. The SQLite store already supports status-filtered reads.

Acceptance: selection reads queued rows only. Filtered durable reads return only
the current database result, excluding stale cached statuses changed by another
writer. Unfiltered reads and in-memory queues retain their existing behavior.

## AP-7: Keep repeated tenants out of a batch

Evidence: the selector documented one job per company/tenant but allowed five.
The live batch selected five Greenhouse jobs on the same tenant, followed by
repeated cooldown deferrals. Those rows consumed batch slots while ready jobs on
other tenants waited.

Acceptance: select at most one row per tenant and company in a batch. Preserve
provider ordering, fit checks, host readiness and deferred jobs for later batches.

## Verification boundary

Test fair admission, shrinking limits, cancellation and browser yield decisions.
Run production typecheck and existing deadline/lifecycle tests. Live submission
counts require observed employer receipts; throughput improvement is not a promise
of a fixed daily count.
