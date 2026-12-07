---
"@ftrdotdev/pi-delegates": patch
---

Retry a failed read on the Effect clock. `SessionRuntime.retry` runs one
operation through `retryPromise`, so a transient failure in the wait loop or the
gate watcher retries on the session's clock instead of dropping the check until
the next push. The wait's deadline, abort racer and backstop stay on the host's
timer port, and a test advances `TestClock` to prove the spacing without
sleeping.
