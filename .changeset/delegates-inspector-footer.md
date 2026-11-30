---
"@ftrdotdev/pi-delegates": minor
---

Show the inspector's state in Pi's footer. The line reads `delegates off ·
/delegates` while the inspector is off, `delegates idle · ctrl+space` while it is
on and quiet, and names the live counters while work is pending. The line follows
the `/delegates` toggle, the restore at session start, and every publication.

The inspector shortcut now refuses with the same hint the command prints when the
inspector is off. A silent key read as a broken one, while the real answer is
`/delegates`.
