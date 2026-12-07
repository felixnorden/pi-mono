---
"@ftrdotdev/pi-tracker": minor
"@ftrdotdev/pi-tui": minor
---

Compact on the next chunk, and warn before the window fills. The tracker now
derives the next unfinished item from its dependency and group structure: a
group edge fuses two items into one component, the marker advances inside the
active component first, and `strict` refuses a completion or a marker move that
lands outside it. At `agent_before_settle` the tracker reads the host context
usage, keeps below the floor, gates a mid-component boundary, and otherwise
decides keep, compact or nudge; the compact case starts pi's compaction with the
next chunk's questions, and the nudge case appends one boundary entry and asks the
agent to finish the open group first. Four `smartCompaction` keys in `tui.json`
move the two thresholds, and the `/settings` command writes them.
