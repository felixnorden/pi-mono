---
"@ftrdotdev/pi-tracker": patch
"pi-delegates": patch
---

Keep compaction while a run streams, and log the inspector attach detail.

`@ftrdotdev/pi-tracker`: the classifier gateway tested
`signal?.aborted !== undefined`, which is true for every live signal. While the
agent streamed, `ctx.signal` was set, so `shouldCompact` answered `disabled`
and compaction never ran. The check now reads `signal?.aborted ?? false`, so
only an aborted run disables it. A session that compacts now does so at the
configured threshold instead of growing without bound.

`pi-delegates`: `describeFailure` unwrapped only `InspectorReadFailed`, so an
`InspectorAttachFailed` produced an empty `detail` in the log. Both errors now
unwrap, and the log names the attach failure's message.
