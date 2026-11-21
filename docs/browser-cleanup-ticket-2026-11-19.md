# Browser cleanup ticket

## AP-3: Dispose owned browser processes after bounded close

The runner drops its browser handle after a 3.5-second close timeout. Its force
cleanup reads `Browser.process()`, which Playwright does not expose. This leaves
browser roots alive until inter-cycle cleanup and defeats the RAM lane limit.

Record the browser PID through supported CDP `SystemInfo.getProcessInfo`, verified
against a local installed Chrome probe. Give each launch a unique ownership flag.
After bounded graceful cleanup, Windows must verify the PID, worker parent and
exact ownership flag before terminating that browser tree. Shared-context runners
must never terminate their parent browser. Preserve cookies and application files.

Acceptance: local fixtures prove owned cleanup, shared-browser safety, bounded
timeout cleanup, and harmless repeated close. Production typecheck must pass.

Implemented: discovery has a two-second bound. If CDP is unavailable, cleanup
requires exactly one Chrome root with the current worker parent and unique
launch token. The run finalizer and forced cleanup reuse bounded `close()`.
Reinitialization clears closing state so a yielded lane can safely launch again.

Verification: four local browser tests passed, including hung graceful cleanup
with and without a discovered PID, a usable shared parent after child cleanup,
and refusal to terminate a browser with a mismatched token. Production typecheck
passed. Evidence is in `out/browser-cleanup-tests.log` and
`out/browser-cleanup-typecheck.log`. Live throughput still requires observation.
