# @ftrdotdev/pi-tui

## 0.13.0

### Minor Changes

- 147faf1: Open an inline editor on `Enter` or `Space` for numeric rows in the `/tui`
  settings dialog. Typed values validate and clamp to each row's bounds, `Esc`
  cancels, and `+`/`-` keep stepping. Move the keybinding hint below the list and
  size the list to the terminal height, including wrapped tab-bar and hint lines,
  so short terminals drop list rows instead of clipping the hint.

## 0.12.0

### Patch Changes

- d5f598e: Adopt `@ftrdotdev/effect-conventions` 0.1.2 and the `tsrs` type-aware lint
  engine, replacing the repository-local Oxlint plugin. No public API change.

  Services declare layers as module-level `<Service>Layer` and `<Service>TestLayer`
  bindings beside the tag, keep their shape inline in `Context.Service`, and use
  the shared Effect data-module aliases (`Arr`, `Str`, `Rec` and `Num`). The header
  and footer render services expose `make` factories for their synchronous mount
  seams, and `VimRouter` callers construct the service value where they need the
  value itself. `bun run doctor` checks the shared preset, the patched toolchain
  and the repository gate.

  Dependency bump: `@effect/tsgo` 0.78.0, `oxlint` 1.97.0, `oxfmt` 0.82.0,
  `typescript` 7.0.2, `tsrs` 7.1.0-rc.3 and the Effect packages 4.2.1.

- 4ba2aae: Count session `usage` entries in the footer totals. Pi 1.8 records cache warming
  and extension usage, such as `pi.appendUsage()` from a subagent, as these entries;
  the fold ignored them and undercounted tokens and cost. The cache-hit rate still
  comes from assistant messages only.

  Dependency bump: Pi packages to 1.8.0.

## 0.11.0

### Patch Changes

- 7f84884: Turn on the `effectNative` preset and convert the tree, so `bun run lint` reports
  nothing under it. No public API change.

  The code now reaches for the Effect helper the rule asks for: `effect/Array`,
  `effect/String` and `effect/Record` instead of the platform's methods, `Schema`
  for a decode and an encode, `DateTime` and `Clock` for a timestamp, and `Console`
  for a line. A synchronous `Schema` decode that could not leave an Effect body uses
  the `*Result` form with `Result.getOrThrow`. `String.repeat` with a negative count
  returns an empty string where it used to throw, and `Array.join` takes an explicit
  separator.

  Dependency bump: oxlint 1.95, `@effect/tsgo` 0.74.2, effect 4.2.0, vitest 5.1.2.

## 0.10.0

### Minor Changes

- 80e3753: Compact on the next chunk, and warn before the window fills. The tracker now
  derives the next unfinished item from its dependency and group structure: a
  group edge fuses two items into one component, the marker advances inside the
  active component first, and `strict` refuses a completion or a marker move that
  lands outside it. At `agent_before_settle` the tracker reads the host context
  usage, keeps below the floor, gates a mid-component boundary, and otherwise
  decides keep, compact or nudge; the compact case starts pi's compaction with the
  next chunk's questions, and the nudge case appends one boundary entry and asks the
  agent to finish the open group first. Four `smartCompaction` keys in `tui.json`
  move the two thresholds, and the `/settings` command writes them.

## 0.9.2

### Patch Changes

- 4fd0168: Declare `pi.image` so the Pi package gallery shows each package's screenshot on
  its card.

## 0.9.1

### Patch Changes

- a7f50b9: Write the README screenshots as Markdown images instead of raw HTML `<img>`
  tags. The published pages keep the same absolute `raw.githubusercontent.com`
  URLs, but npm's README renderer handles Markdown images, and the HTML form left
  the screenshots off the package page.

## 0.9.0

### Minor Changes

- 9b1fcd6: Standardize the `@effect/tsgo` setup and clear every lint finding.

  - The toolchain moves to `@effect/tsgo` 0.73.4, `oxlint` 1.94.0, and
    `oxlint-tsgolint` 7.0.2008.
  - The root `tsconfig.json` now carries the compiler options and the
    `@effect/language-service` plugin, and every package extends it. Stricter
    flags join it: `noUnusedLocals`, `noUnusedParameters`, `noImplicitReturns`,
    `noUncheckedSideEffectImports`, and `exactOptionalPropertyTypes`. Effect
    diagnostics come from oxlint alone: the 13 `recommended` errors fail the
    lint run, and the remaining rules report as warnings.
  - `oxlint` is the only owner of the Effect diagnostics. `tsconfig.json` sets
    the language-service plugin's `diagnostics` to `false`, so `tsc` no longer
    repeats what oxlint reports. The root `oxlint.config.ts` extends the Effect
    `style`, `correctness`, `antipattern` and `recommended` presets in that order;
    oxlint finds it by walking up from each package, so the per-package configs
    are gone.
  - `Schema.Class`, `Schema.TaggedClass`, and `Schema.TaggedError` declarations
    now carry the nominal brand type argument. **Type-level breaking change** for
    code that assigned plain object literals to these types; construct them with
    `.make()` or `new`.
  - `@ftrdotdev/pi-inquiry`: `Keyboard`'s `nextKey` is
    `readonly nextKey: Effect.Effect<KeyEvent>` instead of a zero-argument
    method. **Breaking for code that implements `Keyboard["Service"]`**; callers
    drop the `()`.
  - `@ftrdotdev/pi-tui`: new `withStatus` and `withCounts` helpers replace
    class-instance spreads when a status or count record needs one field
    replaced. The config schema now uses `Schema.Finite` where `Schema.Number`
    accepted `NaN` and infinities.
  - `@ftrdotdev/pi-qrspi`: `readGitMetadata` omits unknown frontmatter fields
    instead of setting them to `undefined`.

- eeb018a: Add `makeRowList`, a generic selectable row list: identity-held selection, arrow and router-decoded movement, section headers, footer, house selection style and a width-and-content render cache. Multi-line rows keep the cursor on their first line and indent their detail span under a rule; an optional `indent` nests child rows, and an optional `follows` relation keeps an opened group's children inside the window.
- 36e53c0: Rebuild the status line around declared chrome facts and one fitting engine.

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

### Patch Changes

- 891568b: Ship `CHANGELOG.md` in the package tarballs.

  - Pi reads a package changelog after an update and lists the new entries under
    "Extension Updates" on the next fresh launch. It reads the file from the
    installed package.
  - The `files` whitelist in each `package.json` left the changelog out, so the
    published tarballs carried no release notes.
  - The README release section now records the requirement.

- 81c4a61: Move the Pi packages to `1.5.0` and build tool parameter schemas with
  `@earendil-works/pi-schema`.

  - `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, and
    `@earendil-works/pi-tui` move from `1.4.0` to `1.5.0`. Pi 1.5.0 validates
    tool arguments with `@earendil-works/pi-schema`.
  - `pi-tracker` and `pi-tui` build `parameters` with pi-schema builders and
    derive the parameter types from pi-schema's `Static`. The `typebox` peer
    dependency is removed.
  - `pi-inquiry` drops its TypeBox type import. Its Effect-generated JSON Schema
    passes to Pi unchanged.
  - Tool validation errors now use pi-schema messages, such as
    `recommended: expected boolean, got string`.

- f8094f4: Show the interface in each package README, and point `homepage` at that package
  README instead of the monorepo root.
- 305cdb7: Move the tui session state behind Effect services and one composition layer.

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

## 0.8.0

### Patch Changes

- c294fe5: Bump the Effect packages to `4.1.1`, `@effect/tsgo` to `0.63.0`, `vitest` to
  `5.0.5`, and the Pi packages to `1.4.0`.

  - `effect`, `@effect/platform-node`, `@effect/platform-node-shared`, and
    `@effect/vitest` move from `4.0.0` to `4.1.1`; `@effect/tsgo` moves from
    `0.47.2` to `0.63.0`.
  - `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, and
    `@earendil-works/pi-tui` move from `1.1.0` to `1.4.0`. No extension API
    changes were needed.
  - `vitest` moves from the 4.1 line to `5.0.5`, the range that
    `@effect/vitest` declares as its peer. `oxlint` moves to `1.90.0` and
    `oxlint-tsgolint` to `7.0.2005`, the pair that `@effect/tsgo` 0.63.0 supports.
  - Effect 4.1.1 marks `effect/FileSystem`, `effect/Path`, `effect/PlatformError`,
    `effect/Graph`, `@effect/platform-node*`, and `@effect/vitest` as unstable.
    Each package `tsconfig.json` now lists them in the language-service plugin
    option `allowedUnstableApis`, so typecheck stays green without per-file
    `@effect-diagnostics` directives.
  - The internal `TuiConfig` schema in `pi-tui` is now a `Schema.Struct` with a type
    alias instead of a `Schema.Class`. The class was only ever used as plain data,
    and the 4.1.1 `schemaClassObjectLiteral` rule flagged every literal and spread.
    `TuiConfig` is not part of the package exports, so no consumer code changes.

## 0.7.0

### Patch Changes

- edb419d: Render the preview widget when the preview tool runs inside a codemode script. Nested tool calls get no TUI row, so the tool now appends its display record as a `preview` custom entry, which the entry renderer draws.
- f4213db: Rename the two smart-compaction confidence knobs so each name states what it measures.

  - `smartCompaction.keepContextThreshold` becomes `smartCompaction.needsContextProbabilityThreshold`. It cuts on the classifier's `needs-context` probability. Raise it to compact more often.
  - `smartCompaction.keepContextMinConfidence` becomes `smartCompaction.minAnswerConfidence`. It floors the answer's self-reported confidence. Raise it to keep context more often.
  - Both old keys still resolve as aliases, so an existing `tui.json` keeps working. The new key wins when both are present.
  - The `/tui` Compaction tab labels become `Needs-context probability` and `Answer confidence floor`.
  - The tracker README no longer states the inverted direction for the probability knob.

## 0.6.0

### Minor Changes

- 3803293: Add mouse-wheel navigation, clipboard copy, and new theme helpers.

  - The footer lists every runtime that matches the working directory, in table order, and joins them with a dim `·`. Previously it showed the first match only. An empty result stays an empty segment.
  - The editor's top border shows pi's working status indicator during a run: spinner and message when they fit, spinner alone on narrow widths. The mode glyph and the scroll hint move behind it in the label slot.
  - `makeBorderedBox` takes a theme background token for `bg` instead of a caller-supplied function. Pass `"customMessageBg"` where the code passed `(s) => theme.bg("customMessageBg", s)`. The border, the embedded label, and the body now paint the same background.
  - `@ftrdotdev/pi-tui` exports derived theme colors: `mixThemeTokens`, `recede`, `emphasize`, and `isDark`. Use them for shades that are not theme tokens, such as a dimmed border or a selected row. `recede` and `emphasize` follow `theme.appearance`, so a light theme needs no special case.
  - The `/tracker` overlay moves the cursor with the mouse wheel and wraps at either end. `[c]` copies the selected list or item and reports `Copied ...` in the overlay.
  - The selected row in the `/tracker` overlay uses the `selectedBg` token.
  - The inquiry questionnaire moves the cursor with the mouse wheel and copies the open question and its options with `ctrl+y`.
  - The header clears the visible screen once per process, on the first regular-mode mount, and never again. Fullscreen owns the alternate screen, where the clear only flickered. A re-mount (`reload`, `new`, `fork`, `/resume`, settings toggle) no longer clears: that write went outside pi-tui and desynced its differential redraw, which left the space for an extension widget blank until the next full repaint.

- 6876f36: Add smart-compaction settings to the `/tui` dialog.

  - A dedicated `Compaction` tab holds the smart-compaction settings. It shows five rows: `Smart compaction` (On/Off toggle), `Compaction classifier` (picker), `Keep-context confidence` (number), `Min confidence` (number), and `Max candidates` (integer).
  - The `+` and `-` keys step `Keep-context confidence` and `Min confidence` by `0.05`, clamped to `0.05..0.95`. The same keys step `Max candidates` by `1`, clamped to `1..20`.
  - The `Compaction classifier` picker cycles credential-available classifiers. `Automatic` is first and means "prefer Clef Flash, then Jev". When no classifier has credentials, the picker falls back to the full catalog.
  - The Compaction tab appears only while the tracker extension is loaded. A session without it never shows tracker-only settings.
  - All five values persist to `tui.json` as `smartCompaction.enabled`, `smartCompaction.classifier`, `smartCompaction.keepContextThreshold`, `smartCompaction.keepContextMinConfidence`, and `smartCompaction.maxCandidates`. The tracker reads these keys.

## 0.5.2

### Patch Changes

- a860f5b: Move the Effect packages to the stable `4.0.0` release and the Pi packages to `1.0.0`.

  - Bump `effect`, `@effect/platform-node`, `@effect/platform-node-shared`, and `@effect/vitest` to `4.0.0`, and `@effect/tsgo` to `0.47.2`.
  - Bump `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, and `@earendil-works/pi-tui` to `1.0.0`.
  - Follow the rc.118 module move: `effect/unstable/process` becomes `effect/process`.
  - Follow the Pi 0.99.0 tool API: tool execution contexts are now `ExtensionToolContext`.
  - `pi-inquiry` gains a `typecheck` script; its two latent type errors are fixed.

## 0.5.1

### Patch Changes

- 4e101f0: Pin `@effect/platform-node-shared` and move the Effect packages to `4.0.0-rc.116`.

  The 0.5.0 packages pinned `effect` and `@effect/platform-node` to `4.0.0-rc.108`. `@effect/platform-node` depends on `@effect/platform-node-shared` with a caret range. Every `4.0.0-rc.*` release shares the `4.0.0` base, so that range resolved to a newer `@effect/platform-node-shared` that imports `effect/ByteSize`. The pinned `effect` has no `ByteSize` module, so loading an extension failed with `Cannot find module '.../effect/dist/ByteSize.js'`.

  - Move `effect`, `@effect/platform-node`, and `@effect/vitest` to `4.0.0-rc.116`.
  - Add `@effect/platform-node-shared` to the `effect` catalog at an exact version, and depend on it directly from `pi-tui` and `pi-tracker`. This stops the transitive range from floating to a release that needs a newer `effect`.

## 0.5.0

## 0.4.0

### Minor Changes

- c89b1a6: Support inline image previews in the `preview` tool and the `/preview` command.

  - Render PNG, JPEG, GIF, WebP, and AVIF files inline via the terminal graphics protocol; the image bytes live only in the TUI and never reach the model's context.
  - Add an AVIF `ispe` box parser for dimensions, which pi-tui's `Image` component does not yet provide; other formats are sized from their base64 payload.
  - Base64-encode image bytes with Web APIs only, chunked so large files do not overflow the call stack.

### Patch Changes

- 2d3c636: Break the footer timer into live model-inference and tool-execution time.

  - Replace the working/done timer's hand-rolled interval fields with a pure, clock-injected activity state machine (`ActivityTracker`): every instant of an agent run is charged to exactly one of four exclusive buckets — inference, tool, wait, or implicit overhead — preserving the waiting-exclusion behavior from the previous changeset.
  - While a run is open, the timer segment shows the total plus a split of inference and tool time with one glyph per bucket (`~ 2s > 1s`); the split yields before the total on narrow widths. A finished run keeps a frozen split next to the done total.
  - Subscribe to pi `message_start`/`message_end` (assistant spans) and `tool_execution_start`/`tool_execution_end` (call-id-paired executions, one union interval for parallel tools) to populate the split live; `session_start`/`session_shutdown` reset it.

- a113d38: Refine the footer working/done timer to exclude time spent waiting on blocking `ctx.ui` prompts.

  - Subscribe to pi 0.84.4+ `ui_prompt_start`/`ui_prompt_end` events so wall-clock spans where the agent waits on the user (`select`, `confirm`, `input`, `editor`, `custom`) stop counting toward `working` and the finished `done` duration.
  - Show a `waiting` label with the wait duration while a prompt is open.
  - Bump the pi catalog to 0.84.4 so the new event types are available.

## 0.3.0

## 0.2.1

### Patch Changes

- Fix bundling issue of relying on ioredis when peer dep isn't needed

## 0.2.0

### Minor Changes

- fe0ac01: Solidify initial tooling, visuals, and configurability between packages
