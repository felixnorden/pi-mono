---
"@ftrdotdev/pi-tui": minor
---

Rebuild the status line around declared chrome facts and one fitting engine.

- Add the fact registry, per-surface declarations, budget engine, chrome port,
  and frame planner. The footer, header, notify line, and editor border now
  read facts through the same contract.
- The header is a deterministic 10-row brand box. The footer drops the
  work-state words, the cache-hit chip, and facts another surface owns. The
  notify line defaults to TPS, TTFT, and stalls. The editor border fits its
  label by declared priority.
- Derive config defaults from the fact registry:
  `footerSegments.runtime`, `telemetry.duration`, `telemetry.tokens`, and
  `telemetry.cost` default off. Every existing key survives. The context row
  label is now `Context usage`.
- The context segment reads `◧ tokens/window` (for example `◧ 100k/200k`);
  unknown tokens show `◧ —/200k`.
- The ascii glyph mode uses distinct, one-column Unicode glyphs. Vim mode keeps
  `N`/`V`/`I` for clarity.
- Move the Effect catalog to 4.1.5 and oxfmt to 0.80.0.
