---
"@ftrdotdev/pi-delegates": minor
---

Add a live inspector: `/delegates` toggles a bordered status strip pushed from durable document observations, and `ctrl+space` opens a floating overlay with a parent/child run tree, pending gates, stop/approve/deny, and an `enter`/`i` detail expansion. Waiting children route approve/deny to the run that owns their gate; new gates send one UI warning and one parent-agent message from a session-level watcher, even while the inspector is off. Announced gates are session entries, so a reload does not repeat them. Finished rows show `took <duration>`; expanded detail is indented under a rule.
