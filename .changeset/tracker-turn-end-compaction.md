---
"@ftrdotdev/pi-tracker": minor
---

Run smart compaction's decision at the end of the turn that completed a tracker
item, not only when the whole run ends. The decision is unchanged: it still
checks the graph, component groups, boundary proof, rule table and classifier.
A compaction it starts or a context warning it produces now happens at that
turn boundary, and the run's settle boundary stays as the fallback.
