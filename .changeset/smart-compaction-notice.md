---
"@ftrdotdev/pi-tracker": patch
---

Show smart compaction before it starts. The tracker posts one
`tracker: smart compaction` info notice immediately before calling Pi's
compaction; keep and nudge decisions do not add it.
