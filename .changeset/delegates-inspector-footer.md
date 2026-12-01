---
"@ftrdotdev/pi-delegates": minor
---

Show the inspector's state in Pi's footer. The line reads `delegates off ·
/delegates` while the inspector is off, `delegates idle · ctrl+space` while it is
on and quiet, and names the live counters while work is pending. It follows the
`/delegates` toggle, the restore at session start, and every publication; an
unchanged publication writes nothing, and a reload or shutdown clears the line
instead of leaving a stale one. A session that never enabled the inspector shows
no line at all.

The README screenshot is a Markdown image now, so npm renders it.

The inspector shortcut now refuses with the same hint `/delegates:overlay`
prints when the inspector is off. A silent key read as a broken one, while the
real answer is `/delegates`.

The `Delegates` box above the editor now stays mounted from activation to
teardown instead of appearing only while work runs. An idle box reads `idle —
ctrl+space`, so the first delegate launch no longer changes whether the box
exists, only what it says. Zero counters no longer print, in the box or in the
footer: both read the same formatter, so the two surfaces cannot drift.
