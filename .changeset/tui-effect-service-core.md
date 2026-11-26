---
"@ftrdotdev/pi-tui": patch
"@ftrdotdev/pi-tracker": patch
"@ftrdotdev/pi-inquiry": patch
---

Move the tui session state behind Effect services and one composition layer.

- Add `SessionLifecycleService`, `ActivityService`, `TurnTelemetryService`,
  `UsageTotalsService` and `RuntimeInfoService`. The chrome port builder, the
  extension entry and the tracker widget read them instead of module-level
  cells, so a session start resets every store from one counter.
- Build the per-program graph in `src/layers.ts`. The runtime probe goes through
  `FileSystem`, `Path` and `ChildProcessSpawner`, with the home directory and a
  live environment read injected at the entry point.
- Compose the tracker's tool graph in `makeTrackerRuntime`, leaving `src/index.ts`
  as the bridge that injects `appendEntry`.
- Guard the inquiry core: no `@earendil-works`, `@effect/platform` or `node:`
  import outside the box-frame carve-out, and no `Layer` construction.

Rendered output is unchanged: the frozen footer and header frames stay
byte-identical at 30/40/60/80/100/120.
