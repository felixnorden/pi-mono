---
"@ftrdotdev/pi-tui": minor
"@ftrdotdev/pi-tracker": minor
"@ftrdotdev/pi-inquiry": minor
"@ftrdotdev/pi-qrspi": patch
---

Standardize the `@effect/tsgo` setup and clear every lint finding.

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
