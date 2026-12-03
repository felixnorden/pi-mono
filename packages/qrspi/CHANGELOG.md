# @ftrdotdev/pi-qrspi

## 0.2.7

### Patch Changes

- d2a31ff: Ship the `LICENSE` file in the tarball and point `repository.directory` at
  `packages/qrspi`, so npm shows the license text and links to the right tree.

## 0.2.6

### Patch Changes

- 891568b: Ship `CHANGELOG.md` in the package tarballs.

  - Pi reads a package changelog after an update and lists the new entries under
    "Extension Updates" on the next fresh launch. It reads the file from the
    installed package.
  - The `files` whitelist in each `package.json` left the changelog out, so the
    published tarballs carried no release notes.
  - The README release section now records the requirement.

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

## 0.2.5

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

## 0.2.4

### Patch Changes

- 4057216: Update the bundled planning-workflow and tdd skills to tag 0.2.0 of the
  `felixnorden/skills` repository.

## 0.2.3

### Patch Changes

- a860f5b: Move the Effect packages to the stable `4.0.0` release and the Pi packages to `1.0.0`.

  - Bump `effect`, `@effect/platform-node`, `@effect/platform-node-shared`, and `@effect/vitest` to `4.0.0`, and `@effect/tsgo` to `0.47.2`.
  - Bump `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, and `@earendil-works/pi-tui` to `1.0.0`.
  - Follow the rc.118 module move: `effect/unstable/process` becomes `effect/process`.
  - Follow the Pi 0.99.0 tool API: tool execution contexts are now `ExtensionToolContext`.
  - `pi-inquiry` gains a `typecheck` script; its two latent type errors are fixed.

## 0.2.2

### Patch Changes

- Add the `pi-package` keyword and related npm keywords to `package.json`.

  The keywords landed after the 0.2.1 publish, so the registry copy has no
  `keywords` field. Keyword-based discovery, including the `pi-package`
  convention, cannot find the package at 0.2.1.

## 0.2.1

### Patch Changes

- Update underlying skills to tag 0.1.2

## 0.2.0

### Minor Changes

- fe0ac01: Solidify initial tooling, visuals, and configurability between packages
