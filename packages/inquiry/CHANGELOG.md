# @ftrdotdev/pi-inquiry

## 0.13.0

### Patch Changes

- Updated dependencies [147faf1]
  - @ftrdotdev/pi-tui@0.13.0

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

- Updated dependencies [d5f598e]
- Updated dependencies [4ba2aae]
  - @ftrdotdev/pi-tui@0.12.0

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

- Updated dependencies [7f84884]
  - @ftrdotdev/pi-tui@0.11.0

## 0.10.0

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

- 32d0e80: Report blocked program status while the `question` tool waits for an answer.

  The tool now passes `blocked: { kind: "question", message }` to
  `ctx.ui.custom()`. Terminals and dashboards that support the Program Status
  Protocol (OSC 7501) show pi as blocked instead of working. The message is
  fixed text: `Answer the question` for one question and `Answer N questions`
  for several. It never contains the question prompt or other model output.

  Requires pi 1.5.0 or newer, the first release with the `blocked` option.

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

- 9e0dd29: Add an optional per-option `recommended` flag to the `question` tool. The tool
  shows a `✓` marker in a reserved column left of the option label.

  - `options[].recommended` (default `false`) marks the option the model suggests.
    On a multi-select question (`multiple: true`), the model can recommend any
    number of options. On a single-choice question, the tool rejects two or more
    recommendations as invalid parameters. The tool does not trim the
    recommendations.
  - This release changes the layout. Every option-block row now reserves a two-cell
    marker column. Option labels, the multi-select checkbox, and the
    "Add your own answer" row move two columns right. Option descriptions and the
    "Current answer" subtitle move two columns right too. Their offset from the
    label is unchanged.
  - The tool description, the `recommended` field description, and the five prompt
    guidelines use short imperative sentences. The model reads the same rules and
    defaults as before.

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

- Updated dependencies [c294fe5]
  - @ftrdotdev/pi-tui@0.8.0

## 0.7.0

### Patch Changes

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

### Patch Changes

- @ftrdotdev/pi-tui@0.5.0

## 0.4.0

### Patch Changes

- Fix terminal-width crashes from emoji and strip model marker emoji from question text.

  - Measure visible widths per grapheme with pi-tui's emoji rule (`RGI_Emoji`, flags, CJK fallback). The old per-code-point table counted `➡️` (U+27A1 + VS16) as one column while pi's crash guard counts two, so a model-written prompt continuation that exactly filled a line overflowed by one column and pi exited hard ("Rendered line exceeds terminal width"). Widths, truncation, and wrapping now match pi-tui's `visibleWidth` exactly.
  - Strip leading marker emoji (`❓`, `➡️`, `⚠️`, …) from question prompts, labels, and option labels/descriptions: the UI already provides selection affordances, so the markers are pure noise (`❓ Q7 — …` renders as `Q7 — …`). Bare text-presentation glyphs (`→`, `•`, `✔`) are left alone.
  - Clamp framed body rows to the content width so a future measurement mismatch can never push a rail past the terminal again.

- 483f6f4: Tighten the agent-facing tool guidance.

  - Rewrite the `question` tool description and prompt guidelines: split long sentences, use the imperative, and make the "cancelled question" guidance concrete.
  - Update the `tracker` tool description so the working-state claim is concrete instead of "live".

- Updated dependencies [c89b1a6]
- Updated dependencies [2d3c636]
- Updated dependencies [a113d38]
  - @ftrdotdev/pi-tui@0.4.0

## 0.3.0

### Minor Changes

- Add multi-select questions so one question can collect several answers.

  - New `multiple` question parameter (default `false`). When `true` the
    question renders as checkboxes and the user picks several options: Space
    toggles a box on or off, Enter confirms the selection and moves on.
  - `allowOther` still applies to multi-select questions: the user can add
    custom alternatives one at a time through the "Add your own answer" entry.
  - A multi-select question contributes one `Answer` per chosen option or typed
    alternative in the result, all sharing the question's `id`; the tool groups
    them together in its output.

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
