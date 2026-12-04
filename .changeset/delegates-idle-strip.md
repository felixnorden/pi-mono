---
"@ftrdotdev/pi-delegates": patch
---

Hide the `Delegates` strip while the inspector is on and no delegation is live. The strip now
mounts on the first non-zero counter — running, queued, waiting, a pending gate or a pending
request — and unmounts when the work settles. The footer keeps `delegates idle · ctrl+space`,
so the inspector stays discoverable while the box no longer takes screen space when idle.
