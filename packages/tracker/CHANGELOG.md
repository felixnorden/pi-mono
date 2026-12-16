# @ftrdotdev/pi-tracker

## 0.13.0

### Patch Changes

- 16d6f26: Show smart compaction before it starts. The tracker posts one
  `tracker: smart compaction` info notice immediately before calling Pi's
  compaction; keep and nudge decisions do not add it.
- Updated dependencies [147faf1]
  - @ftrdotdev/pi-tui@0.13.0

## 0.12.0

### Minor Changes

- f8b3506: Run smart compaction's decision at the end of the turn that completed a tracker
  item, not only when the whole run ends. The decision is unchanged: it still
  checks the graph, component groups, boundary proof, rule table and classifier.
  A compaction it starts or a context warning it produces now happens at that
  turn boundary, and the run's settle boundary stays as the fallback.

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

- Updated dependencies [d5f598e]
- Updated dependencies [4ba2aae]
  - @ftrdotdev/pi-tui@0.12.0

## 0.11.0

### Minor Changes

- ef07ea8: Draw a group gutter in the widget and the `/tracker` items pane. A group's
  first member carries `╭1`, its last `╰1`, and the members between `│1`; a row
  outside every group keeps blank columns. The corners mark the true ends, so a
  scrolled or truncated window still shows the bar, and a group split by unrelated
  rows keeps one ordinal on every member. A done member keeps its bar, so a
  half-finished group stays visible.

  The number is the component ordinal: the same number the `list` action prints as
  `‹1›` and a strict refusal names. A component with no group still takes a
  number, so a gutter can skip from 1 to 3. The `list` action keeps its compact
  tag, so no tool output changes, and a list with no group edge renders exactly as
  before.

- 9558f6d: Ship the `tracker-workflow` skill. It is advertised by the package and loaded before
  planning a body of work: five actions first, then the model that explains them — a
  group is the unit `strict` enforces and the one compaction waits for, a compaction
  leaves a summary while titles and descriptions survive, and references and products
  keep the record — then how a plan, a design or an outline is recorded as a product of
  the item that writes it. The always-loaded copy now names the skill, and the copy
  errors it carried are fixed.

  The release group is fixed, so `@ftrdotdev/pi-tui` and `@ftrdotdev/pi-inquiry`
  version with `@ftrdotdev/pi-tracker` on this change.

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

- Updated dependencies [7f84884]
  - @ftrdotdev/pi-tui@0.11.0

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

### Patch Changes

- Updated dependencies [80e3753]
  - @ftrdotdev/pi-tui@0.10.0

## 0.9.2

### Patch Changes

- 4fd0168: Declare `pi.image` so the Pi package gallery shows each package's screenshot on
  its card.
- Updated dependencies [4fd0168]
  - @ftrdotdev/pi-tui@0.9.2

## 0.9.1

### Patch Changes

- a7f50b9: Write the README screenshots as Markdown images instead of raw HTML `<img>`
  tags. The published pages keep the same absolute `raw.githubusercontent.com`
  URLs, but npm's README renderer handles Markdown images, and the HTML form left
  the screenshots off the package page.
- Updated dependencies [a7f50b9]
  - @ftrdotdev/pi-tui@0.9.1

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

- 5f4dbba: Add a second smart-compaction eval corpus for declared-format items. The new
  pipeline harvests only cases whose snapshot carries a `description`, `refs`, or
  `produces` key, freezes the resolved facts for each declared head, draws a
  seeded quota sample in two explicit passes, audits ten replays per row, and
  gates the declared rows against the control base rate.

  - `eval:harvest:v2`, `eval:facts`, `eval:sample`, `eval:audit`, `eval:answers`,
    `eval:score`, and `eval:freeze` are new. `eval:rules` and `eval:promote`
    learn the declared corpus and its `v2-a`/`v2-b` pass list.
  - `eval:facts` stops before labeling when no behavior-changing row can reach
    10 firings per pass.
  - Promotion is additive and runs on the declared corpus only: it writes the
    union of the frozen old floor and the v2 accepted set. Removal needs
    `--remove`, and an abstain row is never promoted.
  - The label card hides the replayed row and its provenance until the answer
    locks, then reveals both and offers a surprise flag. `--suggest` is refused
    for the declared corpus.
  - `evals/data` keeps the legacy corpus frozen. The declared corpus and its
    evidence live under `evals/data/v2/` and `evals/data/v2-evidence/`. Both are
    git-ignored and local-only; only the hand-written `evals/data/synthetic/`
    fixture is tracked. Evidence copies replace session file names with stable
    hashes and drop real list names, and `evals/privacy.test.ts` guards the
    ignore rules.

### Patch Changes

- 891568b: Ship `CHANGELOG.md` in the package tarballs.

  - Pi reads a package changelog after an update and lists the new entries under
    "Extension Updates" on the next fresh launch. It reads the file from the
    installed package.
  - The `files` whitelist in each `package.json` left the changelog out, so the
    published tarballs carried no release notes.
  - The README release section now records the requirement.

- cd27584: Keep compaction while a run streams.

  `@ftrdotdev/pi-tracker`: the classifier gateway tested
  `signal?.aborted !== undefined`, which is true for every live signal. While the
  agent streamed, `ctx.signal` was set, so `shouldCompact` answered `disabled`
  and compaction never ran. The check now reads `signal?.aborted ?? false`, so
  only an aborted run disables it. A session that compacts now does so at the
  configured threshold instead of growing without bound.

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

- Updated dependencies [891568b]
- Updated dependencies [9b1fcd6]
- Updated dependencies [eeb018a]
- Updated dependencies [81c4a61]
- Updated dependencies [f8094f4]
- Updated dependencies [305cdb7]
- Updated dependencies [36e53c0]
  - @ftrdotdev/pi-tui@0.9.0

## 0.8.0

### Minor Changes

- d136652: Add h/j/k/l navigation to the `/tracker` overlay, gated on the TUI `vim` toggle.

  - `j`/`k` move the cursor and `h`/`l` switch panes, in both the lists pane and
    the items pane.
  - Arrow keys always work. Arrow left and right now switch panes as well.
  - The vim keys are live only when `vim` is on in the shared `tui.json`. The
    overlay reads that toggle when it opens and shows the vim keys in its help
    line only when they are active.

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

- 454ca8b: Stop the observe-only rule report from writing to the console.

  The settle decider logged the fired rule with `Effect.logInfo` before asking the
  classifier. Effect's default logger writes to stdout; pi's TUI redirects that to
  stderr, which bypasses the differential renderer, so the line stuck in the
  editor area. The fired rule and its verdict stay available in the
  `tracker/reliance-decision` session entry.

- Updated dependencies [c294fe5]
  - @ftrdotdev/pi-tui@0.8.0

## 0.7.0

### Minor Changes

- 5ede9f6: Author items with a title, a description, and declarations, and let a measured
  rule decide a compaction before the classifier.

  - `add_item` becomes `add_items` and takes `items`, a non-empty array of item
    objects. Every item is declared the same way, as
    `{title, description?, refs?, produces?, deps?}`. `create_list`'s
    `initial_items` takes the same objects. The old `text` field and the `title`
    container are rejected, so a field can never nest as `title.title`.
  - `update_items` keeps its scalar form (`item_id` plus fields) and its batch form
    (`list_id` + `items` patches, each with an `item_id`).
  - A legacy item with one `text` string still loads: the first line becomes the
    title and the rest becomes the description.
  - The widget shows the title, with the description dimmed on the line below. The
    `/tracker` overlay shows the full description.
  - The extension records what each batch wrote, read, and ran, and resolves an
    item's declared references and products against disk at the settle boundary. A
    rule row that cleared the eval gate compacts the ready frontier on its own.
    Every other row reports its name and hands the frontier to the classifier.
  - An item with a declaration records the fired row and the resolved states as a
    compact `tracker/reliance-decision` session entry. The entry feeds the rule
    eval, so a declared row's live coverage is measurable.
  - `update_items` now rejects a top-level `refs` or `produces` alongside `items`.
    The call was accepted before, and the declarations were dropped.

### Patch Changes

- f4213db: Rename the two smart-compaction confidence knobs so each name states what it measures.

  - `smartCompaction.keepContextThreshold` becomes `smartCompaction.needsContextProbabilityThreshold`. It cuts on the classifier's `needs-context` probability. Raise it to compact more often.
  - `smartCompaction.keepContextMinConfidence` becomes `smartCompaction.minAnswerConfidence`. It floors the answer's self-reported confidence. Raise it to keep context more often.
  - Both old keys still resolve as aliases, so an existing `tui.json` keeps working. The new key wins when both are present.
  - The `/tui` Compaction tab labels become `Needs-context probability` and `Answer confidence floor`.
  - The tracker README no longer states the inverted direction for the probability knob.

- Updated dependencies [edb419d]
- Updated dependencies [f4213db]
  - @ftrdotdev/pi-tui@0.7.0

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

- 56780b8: Start smart compaction when a tracker item completes.

  - Completing an item in the active list starts one classifier call at the settle boundary. The call asks one two-label choice question per judged item: `needs-context` or `stands-alone`. It judges the whole ready frontier, dependents first, up to `smartCompaction.maxCandidates` items. It keeps the context when any item needs the completed work. When no item needs it, the extension starts Pi's own compaction. It then resumes the session with a pointer that names the next ready item.
  - Classification reads five keys from `tui.json`: `smartCompaction.enabled`, `smartCompaction.classifier`, `smartCompaction.keepContextThreshold`, `smartCompaction.keepContextMinConfidence`, and `smartCompaction.maxCandidates`. It fails open. A disabled feature, no credential-available classifier, an error, a timeout, an aborted run, or an unready list keeps the full context.
  - `smartCompaction.keepContextThreshold` sets the probability of `needs-context` at or above which the context is kept. The default is `0.5`. A value outside `(0, 1)` falls back to the default.
  - `smartCompaction.keepContextMinConfidence` sets the answer confidence below which the context is kept. The default is `0.5`. A value outside `(0, 1)` falls back to the default. The floor only adds keeping, so an unsure answer cannot cause a premature compaction.
  - `smartCompaction.maxCandidates` caps how many ready items one classification judges. The default is `8`. An integer outside `1..20` falls back to the default.
  - The preference order is Cloudflare Clef Flash, then TypeSafe Jev, then OpenCode's Jev. The OpenCode entries are the fallback when only OpenCode credentials are configured. `smartCompaction.classifier` overrides the order. The shared config keys are pinned by `test-fixtures/tui-config.contract.json`.

### Patch Changes

- Updated dependencies [3803293]
- Updated dependencies [6876f36]
  - @ftrdotdev/pi-tui@0.6.0

## 0.5.2

### Patch Changes

- a860f5b: Move the Effect packages to the stable `4.0.0` release and the Pi packages to `1.0.0`.

  - Bump `effect`, `@effect/platform-node`, `@effect/platform-node-shared`, and `@effect/vitest` to `4.0.0`, and `@effect/tsgo` to `0.47.2`.
  - Bump `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, and `@earendil-works/pi-tui` to `1.0.0`.
  - Follow the rc.118 module move: `effect/unstable/process` becomes `effect/process`.
  - Follow the Pi 0.99.0 tool API: tool execution contexts are now `ExtensionToolContext`.
  - `pi-inquiry` gains a `typecheck` script; its two latent type errors are fixed.

- Updated dependencies [a860f5b]
  - @ftrdotdev/pi-tui@0.5.2

## 0.5.1

### Patch Changes

- 4e101f0: Pin `@effect/platform-node-shared` and move the Effect packages to `4.0.0-rc.116`.

  The 0.5.0 packages pinned `effect` and `@effect/platform-node` to `4.0.0-rc.108`. `@effect/platform-node` depends on `@effect/platform-node-shared` with a caret range. Every `4.0.0-rc.*` release shares the `4.0.0` base, so that range resolved to a newer `@effect/platform-node-shared` that imports `effect/ByteSize`. The pinned `effect` has no `ByteSize` module, so loading an extension failed with `Cannot find module '.../effect/dist/ByteSize.js'`.

  - Move `effect`, `@effect/platform-node`, and `@effect/vitest` to `4.0.0-rc.116`.
  - Add `@effect/platform-node-shared` to the `effect` catalog at an exact version, and depend on it directly from `pi-tui` and `pi-tracker`. This stops the transitive range from floating to a release that needs a newer `effect`.

- Updated dependencies [4e101f0]
  - @ftrdotdev/pi-tui@0.5.1

## 0.5.0

### Minor Changes

- 8b7b62b: Add item dependencies as a DAG, with readiness gates and a derived display order.

  - Every item carries a permanent id, unique within its list and never reused.
    Removing an item leaves a gap in the numbering instead of renumbering the
    items after it, so a reference you already hold stays valid.
  - The `update_item` batch form now takes `item_id` per patch. It replaced the
    positional `index` field, so callers that used positions must switch. A batch
    applies its patches in order, so one call can complete a chain; a completion
    that comes before its blocker in the array is refused.
  - Declare dependencies with `deps`: same-list `listName:id` references, either
    on the item object or through `update_item`. `deps` replaces the set, so pass
    `[]` to clear it. A dependency that would close a cycle is rejected, and the
    error names the cycle.
  - Completing a blocked item fails and the error names the blockers. Removing an
    item that other items depend on fails and the error names the dependents.
    Reopening never fails and does not cascade: the result notes any dependents
    that are now done but blocked, and a `deps` edit that leaves a done item
    waiting is reported the same way.
  - The `deps` report names the set before and after whenever the two differ, so a
    dependency that a call dropped is visible.
  - The `list` action marks blocked items with `(blocked by ...)` and done items
    whose dependency is open with `(waiting on ...)`. It ends every list that has
    dependencies with a `Ready now` line; a list with no `blocked by` marker has
    nothing blocked, and an edge-free list keeps the output it had before.
  - The widget marks the current (first ready) item with `●`, other ready items
    with `○`, blocked items with `⊘`, and done items with `✓`.
  - The widget, the `list` action, and the `/tracker` items pane render items in
    a stable dependency order. A list with no dependencies keeps its stored
    order, and its output is byte-identical to before.
  - A session saved before this change loads with each item id equal to its
    position, so its references still resolve.

### Patch Changes

- 964a496: Collapse long lists in the widget and fix the scalar `update_item` crash.

  - Keep the first item, the current item (the first item still open), and the last item visible when the active list has more items than the widget can show. Collapse the items outside that window into a `⋮` row, and show the row only when items are hidden between the visible rows.
  - Mark the current item with a filled `●` in the accent color, so the item being worked on stands out from the other open items.
  - Fix `update_item` with `item_id`, which failed with `items.map is not a function`. Both `update_item` forms now return an affected-items array.

- @ftrdotdev/pi-tui@0.5.0

## 0.4.0

### Patch Changes

- 483f6f4: Tighten the agent-facing tool guidance.

  - Rewrite the `question` tool description and prompt guidelines: split long sentences, use the imperative, and make the "cancelled question" guidance concrete.
  - Update the `tracker` tool description so the working-state claim is concrete instead of "live".

- Updated dependencies [c89b1a6]
- Updated dependencies [2d3c636]
- Updated dependencies [a113d38]
  - @ftrdotdev/pi-tui@0.4.0

## 0.3.0

### Minor Changes

- Make `update_item` batching per-list and mirror `add_item`.

  - `update_item`'s batch form changed from `items=[{item_id, text?, done?}, ...]`
    (each id naming its own list) to `list_id` (required) plus
    `items=[{index, text?, done?}, ...]`, where `index` is the item's 1-based
    position in that list.
    This mirrors `add_item`'s `list_id + text[]` shape, so one batch stays within
    a single list.
  - The scalar `item_id` + `text`/`done` form is unchanged.
  - `doneMarkReminder` now fires only on the terminal batch — two or more items
    marked done with no open items left behind — instead of any multi-done call.

### Patch Changes

- @ftrdotdev/pi-tui@0.3.0

## 0.2.1

### Patch Changes

- Updated dependencies
  - @ftrdotdev/pi-tui@0.2.1

## 0.2.0

### Minor Changes

- fe0ac01: Solidify initial tooling, visuals, and configurability between packages

### Patch Changes

- Updated dependencies [fe0ac01]
  - @ftrdotdev/pi-tui@0.2.0
