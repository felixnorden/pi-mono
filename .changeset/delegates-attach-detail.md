---
"@ftrdotdev/pi-delegates": patch
---

Name the inspector attach failure in the log.

`@ftrdotdev/pi-delegates`: `describeFailure` unwrapped only `InspectorReadFailed`, so an
`InspectorAttachFailed` produced an empty `detail` in the log. Both errors now
unwrap, and the log names the attach failure's message.
