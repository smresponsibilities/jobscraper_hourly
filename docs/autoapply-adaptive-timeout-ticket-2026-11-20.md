# AP-9: Give progressing long forms an adaptive deadline

The runner's inner activity watchdog allows an activity extension, but the drain
wraps it in a fixed remaining-attempt timer. That outer timer closes a long form
even while its fields are being filled. Generic step heartbeats also cannot
distinguish a long application from a login loop.

Use one activity budget for the drain and runner. Keep the initial five-minute
whole-attempt budget and ninety-second idle cutoff. Only observed application
fields and an increase in filled fields authorize extension. Allow six seconds
per observed field plus one minute for navigation, and ninety seconds of runway
on new fill progress, capped at fifteen minutes including setup. For example,
an eighty-field form can receive nine minutes; a two-hundred-field form cannot
exceed the fifteen-minute cap. A login loop or unchanged field count gets no
extension. An already expired budget cannot be revived.

The outer timer must use the same total and idle deadline as the inner watchdog.
Its cancellation callback still freezes the runner before asynchronous cleanup.
Preserve explicit standalone timeout behavior, receipt evidence, and ambiguous
submission guards.

Verify form-size extension, progress runway, the hard cap, idle stalls, no-field
login activity, expired-budget rejection, and outer cancellation/rearming using
fake time or short timers. Run production typecheck and focused deadline tests.
