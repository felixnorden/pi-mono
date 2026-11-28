---
"@ftrdotdev/pi-tracker": patch
---

Keep compaction while a run streams.

`@ftrdotdev/pi-tracker`: the classifier gateway tested
`signal?.aborted !== undefined`, which is true for every live signal. While the
agent streamed, `ctx.signal` was set, so `shouldCompact` answered `disabled`
and compaction never ran. The check now reads `signal?.aborted ?? false`, so
only an aborted run disables it. A session that compacts now does so at the
configured threshold instead of growing without bound.
