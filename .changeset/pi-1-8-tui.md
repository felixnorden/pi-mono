---
"@ftrdotdev/pi-tui": patch
---

Count session `usage` entries in the footer totals. Pi 1.8 records cache warming
and extension usage, such as `pi.appendUsage()` from a subagent, as these entries;
the fold ignored them and undercounted tokens and cost. The cache-hit rate still
comes from assistant messages only.

Dependency bump: Pi packages to 1.8.0.
