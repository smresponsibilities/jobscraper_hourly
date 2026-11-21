# AP-10: Verify supervisor recovery and identify its own processes

The live supervisor was running, and its log showed three worker exits followed
by replacement launches. The current worker also remained alive with current RAM
health telemetry. Zero submissions is not evidence that the supervisor is dead.

Two concrete defects obscured diagnosis: supervisor timestamps used local time
with a literal UTC suffix, and lock-based process lookup accepted a matching
script name from any workspace. The launch log also identified the command-shell
wrapper as the worker.

Use UTC timestamps, require the exact workspace script in process lookup, label
the wrapper PID accurately, and make `-CheckOnly` report the verified worker PID
and telemetry age. Preserve exclusive supervisor locking, existing restart/backoff,
user stop flags and running applications. Never force-restart a live worker merely
because it has not submitted a job recently.

Verify identity rejection, stale-lock fallback, dead-worker launch/restart and
stop behavior using isolated mocks. Parse the production script, then inspect
live status read-only. A live restart is not needed to test these defects.
