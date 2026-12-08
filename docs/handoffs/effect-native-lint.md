# Plan: enable the `effectNative` lint preset

## Goal

Add `effectNative` from `@effect/tsgo/oxlint-presets` to `oxlint.config.ts` and
drive every warning it raises to zero, so `bun run check` stays green after every
commit.

The preset holds 28 `effecttsgo` rules, one of them already in `recommended`. 18
report on this tree and need work. 10 report nothing:
`abort-controller-in-effect`, `crypto-random-uuid`,
`crypto-random-uuid-in-effect`, `global-fetch`, `global-fetch-in-effect`,
`global-random`, `global-random-in-effect`, `global-timers-in-effect`,
`promise-all-in-effect`, `promise-race-in-effect`.

## Status

- Commit 0 — the dependency bump, the 4 void sites and the effect pin: done.
- Slice 1 — the preset, 18 temporary `"off"` entries, 3 overrides, 119 header
  disables, the guard test and 2 changesets: done. With the three heavy rules
  flipped to `warn`, `bunx oxlint --type-aware packages` reports 2599 warnings,
  which is exactly 1315 + 928 + 356: every header and every override holds.
- Slices 2-15 — one rule each, converted in the commit that deletes its `"off"`
  entry: done. `prefer-effect-array` closed at all 1315 sites.
- Slice 16 — `async-function` at 353 measured sites, not 356: done in five
  commits. 13 sites were converted; 17 were already the pi entry points; 128 are
  the delegates source sites on the port boundary; 26 are delegates test sites
  under the same paths; 169 are test files elsewhere that drive a
  Promise-shaped double. Each exemption is one override entry or one file header,
  with a reason.
- Slice 17 — the policy section and this table: done.
  `bunx oxlint --type-aware packages` reports 0 diagnostics. The last `"off"`
  entry went in slice 16b, with the override that replaced it, so slice 17
  carries docs only.

## Measured baseline

Measured on `fix/linting-improvements` with `effectNative` added to `extends`:

```sh
bunx oxlint --type-aware -f json packages > /tmp/lint.json
```

| Fact                                  | Value                                                |
| ------------------------------------- | ---------------------------------------------------- |
| Diagnostics on the tree               | 5178 in 304 of 401 linted files                      |
| Diagnostics from the 18 preset rules  | 5174; the other 4 are `no-meaningless-void-operator` |
| Sites exempted by the decisions below | 2056                                                 |
| Sites to fix                          | 3118 across the 18 reporting rules                   |
| Diagnostics with an autofix           | 0 — oxlint `--fix` changes nothing                   |
| Further sites outside `packages/`     | 13 in `oxlint-plugins/effect-conventions.ts`         |
| Pre-existing failures from the bump   | 5 — 4 void warnings and the effect version pin       |

Two measurements drive the decisions below:

- **No directory is Effect-free.** `packages/tracker/evals` is 48 files and 12 of
  them import `effect`. So "this module has no Effect dependency" cannot be a
  path override.
- **Host coupling is package-wide.** `packages/delegates/src/domain` holds 402
  `async-function` sites and 27 of its 33 files import `@earendil-works/*`. Only
  33 source `async-function` sites sit in `src/extension/`.

## Decisions

| Decision                  | Answer                                                                                                                                                                 |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Exemption shape           | Per rule, not per directory: only the Promise-shaped rules stop at the host boundary                                                                                   |
| Effect-free modules       | Exempt, written as one file-header disable per file                                                                                                                    |
| `async-function` scope    | Off at the pi host, the delegates port boundary and Promise-driven test files; convert the rest                                                                        |
| Promise-driven test files | File-header disable; the trigger is an import from `test-support` of `stub-*`, `wait`, `platform` or `fake-*`                                                          |
| `lint:root` surface       | File-header disable in `oxlint-plugins/effect-conventions.ts`                                                                                                          |
| Stale-header drift        | A test fails when a file with a `imports no Effect module` header imports `effect`                                                                                     |
| Severity                  | Keep the presets' `warn`; every lint script passes `--deny-warnings`, which is the gate                                                                                |
| Count reporting           | No committed script; the two commands below are the per-slice proof                                                                                                    |
| Disable comments          | `-- <reason>` plus a reviewer; no numeric cap. A file that collects them becomes an override                                                                           |
| Dependency bump           | Commit 0 on this branch: the bump, the 4 void fixes and the effect pin                                                                                                 |
| Commit granularity        | One commit per rule; the three heavy rules split per package                                                                                                           |
| `Array.join`              | Convert with an explicit `","` separator                                                                                                                               |
| Docs                      | One policy section in `docs/effect-conventions.md`, no per-rule table rows                                                                                             |
| Changeset                 | Two entries in slice 1: `pi-delegates`+`pi-qrspi`, and the fixed group. A private package needs none: `privatePackages.version` is `false` in `.changeset/config.json` |

## Exemptions

Exemptions are written in two places: an override in `oxlint.config.ts`, or a
header in the file itself. Nothing else is exempt.

| Exempt                                                              | Sites | Where it is written            |
| ------------------------------------------------------------------- | ----- | ------------------------------ |
| `packages/qrspi/**` — no `effect` dependency                        | 83    | Override in `oxlint.config.ts` |
| `**/scripts/**` and `**/*.mjs`                                      | 36    | Override in `oxlint.config.ts` |
| Files that import no `effect` module                                | 1162  | Header disable in 89 files     |
| `async-function` and `new-promise` in `packages/*/src/extension/**` | 281   | Override in `oxlint.config.ts` |
| `async-function` in 29 Promise-driven test files                    | 494   | Header disable in 29 files     |
| `async-function` under the delegates port boundary                  | 154   | Override in `oxlint.config.ts` |

At slice 1 that was 118 header-disabled files in `packages/` plus
`oxlint-plugins/effect-conventions.ts`, 119 in total. 91 files import no `effect`
module, but 2 of them sit in `src/extension/` and broke only the two rules the
override already covers, so 89 carry a header. Of the 91, 43 are source and 48
are test, evals and test-support; 35 are in `packages/tracker/evals`.

Later slices added headers, so the tree now measures 170 files with a file-level
`oxlint-disable effecttsgo/…` header: 58 name `async-function`, 90 name
`imports no Effect module`, and a file can be in both counts because one header
may name several rules. `rg -l 'oxlint-disable effecttsgo' packages oxlint-plugins
| wc -l` prints 170.

A header names only the rules that file breaks, and a file with a `#!` line
carries it on line 2:

```ts
/* oxlint-disable effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-string -- imports no Effect module, so the Effect-native form is unavailable */
```

## Commit 0: the dependency bump

`package.json` and `bun.lock` already carry the bump in the working tree: oxlint
1.94 → 1.95, effect 4.1.5 → 4.2.0, `@effect/tsgo` 0.73.4 → 0.74.2. The 4
`no-meaningless-void-operator` warnings exist only under 1.95.

Commit the bump with its 5 fixes as commit 0, so it is not hidden inside a lint
change. Three shapes of `void`, not one:

- `packages/tui/src/ui/footer.test.ts:206,216,311,321` — `void cleanup;` discards
  a binding, not a call. Drop the `const cleanup =` and leave `installFooter(…)`
  as a statement. Removing only the `void` leaves `cleanup` unread, and
  `tsconfig.json:25` sets `"noUnusedLocals": true`.
- `packages/tui/src/ui/footer.test.ts:322` — `requestRender: () => void renders++`
  discards an increment. Use a block body: `() => { renders++; }`.
- `packages/delegates/src/domain/orchestration/workflow.test.ts` — `void (await
  launch(…))` becomes `await launch(…)`. Keep `void` on
  `runtime.harness.closed.then(…)`: dropping it raises
  `typescript/no-floating-promises`, and the two rules leave no other spelling for
  a promise the test registers but never awaits.
- `packages/delegates/src/package-manifest.test.ts:106-108` — the bump moves the
  catalog to 4.2.0, so the three pinned `"4.1.5"` strings become `"4.2.0"`. This is
  the fifth fix: without it `bun run test` fails with
  `expected '4.2.0' to equal '4.1.5'`.

`bun run check` must exit 0 before slice 1 starts.

## Config change (slice 1)

```ts
import {
  antipattern,
  correctness,
  effectNative,
  recommended,
  style,
} from "@effect/tsgo/oxlint-presets";

// Every rule `effectNative` holds, so a path with no Effect dependency switches
// the whole set off instead of listing 28 rules at each such path.
const effectNativeOff = {
  "effecttsgo/abort-controller-in-effect": "off",
  // … 28 entries …
} as const;

export default defineConfig({
  extends: [style, correctness, antipattern, effectNative, recommended],
  rules: {
    // Temporary: one entry is deleted per slice below. The comment carries the
    // count measured on the day it was added, so a stale entry is visible.
    "effecttsgo/prefer-effect-array": "off", // 1315 sites, slice 15
    // … one line per reporting rule that is not yet converted …
  },
  overrides: [
    {
      // qrspi declares no `effect` dependency, so no Effect API is available.
      files: ["packages/qrspi/**"],
      rules: { ...effectNativeOff },
    },
    {
      // Repository tooling runs outside any Effect runtime. `**/scripts/**`
      // rather than `scripts/**`: the guarded tree also lives at
      // `packages/delegates/scripts/`.
      files: ["**/scripts/**", "**/*.mjs"],
      rules: { ...effectNativeOff },
    },
    {
      // The pi host calls these modules through a Promise API, and the repo
      // accepts a Promise boundary there. See docs/effect-conventions.md.
      files: ["packages/*/src/extension/**"],
      rules: {
        "effecttsgo/async-function": "off",
        "effecttsgo/new-promise": "off",
      },
    },
  ],
});
```

Keep `recommended` last: oxlint applies a later `extends` entry over an earlier
one, and only `recommended` marks its 13 correctness rules as `error`.

Slice 1 also lands the 119 header disables, the guard test in
`packages/delegates/src/lint-headers.test.ts`, and two changeset entries: one for
`pi-delegates` and `pi-qrspi`, one for the fixed group `pi-tui`, `pi-tracker` and
`pi-inquiry`. They cannot be one entry: `packages/delegates/src/package-manifest.test.ts:141`
fails when a changeset naming `pi-delegates` also names a fixed-group package.

## Slices

| #   | Slice                                     | Sites | Commits | API or shape                                    |
| --- | ----------------------------------------- | ----- | ------- | ----------------------------------------------- |
| 0   | Dependency bump, 4 void sites, effect pin | 5     | 1       | three `void` shapes, then the 4.2.0 pin         |
| 1   | Preset, overrides, headers, changesets    | 0     | 1       | config, 119 headers, guard test, 2 changesets   |
| 2   | `extends-native-error`                    | 1     | 1       | `Schema.TaggedError`                            |
| 3   | the four `*-in-effect` rules              | 44    | 1       | `Clock`, `Console`, `Config`, `Schema`          |
| 4   | `instance-of-schema`                      | 67    | 1       | `Schema.is(schema)(value)`                      |
| 5   | `schema-sync`                             | 30    | 1       | move the decode out of the Effect body          |
| 6   | `process-env`                             | 17    | 1       | read the value at layer construction            |
| 7   | `global-date`                             | 19    | 1       | `DateTime.now`, or a `Clock` from the layer     |
| 8   | `global-timers`                           | 38    | 1       | `Effect.sleep`, `TestClock` in tests            |
| 9   | `global-console`                          | 1     | 1       | `Console.log`                                   |
| 10  | `new-promise`                             | 51    | 1       | `Effect.async`, `Effect.tryPromise`             |
| 11  | `node-builtin-import`                     | 50    | 1       | `FileSystem`, `Path` from the layer             |
| 12  | `global-json`                             | 140   | 1       | `Schema.fromJsonString`, `Schema.toCodecJson`   |
| 13  | `prefer-effect-record`                    | 61    | 1       | `Record.keys/values/entries/fromEntries`        |
| 14  | `prefer-effect-string`                    | 928   | 5       | `String.*`, one commit per package              |
| 15  | `prefer-effect-array`                     | 1315  | 5       | `Array.*`, one commit per package               |
| 16  | `async-function`                          | 353   | 5       | `Effect.fn`, `withVitest`; the rest name a port |
| 17  | Close out                                 | 0     | 1       | last `"off"` line, policy section in the docs   |

30 commits. No commit exceeds ~600 sites.

Slice 14 and 15 order the packages largest first: `prefer-effect-string`
delegates 518, tui 240, tracker 120, inquiry 37, test-kit 13;
`prefer-effect-array` delegates 577, tracker 515, tui 151, inquiry 57, test-kit 15.
Slice 16 measured 353 and splits as delegates 155, tracker 137, tui 38, test-kit 5,
inquiry 1; extending the host override to the three pi entry points removed 17
before the first package commit.

## What each rule costs

| Rule                         | Source | Test | Total | Note                                                              |
| ---------------------------- | ------ | ---- | ----- | ----------------------------------------------------------------- |
| `prefer-effect-array`        | 459    | 856  | 1315  | 248 of them are `join`; 2 use a 3-parameter callback              |
| `prefer-effect-string`       | 113    | 815  | 928   | `repeat` with a negative count stops throwing                     |
| `async-function`             | 145    | 208  | 353   | 13 converted; 340 name a Promise boundary                         |
| `global-json`                | 11     | 129  | 140   | most are assertions on a fixture                                  |
| `instance-of-schema`         | 10     | 57   | 67    | a class instance is not a decoded value                           |
| `prefer-effect-record`       | 11     | 50   | 61    | `Record.keys` types the key union, not `string[]`                 |
| `new-promise`                | 4      | 47   | 51    | host callbacks resolve, they do not yield                         |
| `node-builtin-import`        | 24     | 26   | 50    | `fs` and `path`; `tracker/evals` keeps `node:fs` behind a disable |
| the four `*-in-effect` rules | 3      | 41   | 44    | the Effect API is already in scope at these sites                 |
| `global-timers`              | 2      | 36   | 38    | a wait helper must keep a real deadline                           |
| `schema-sync`                | 10     | 20   | 30    | ordering of parse vs effect                                       |
| `global-date`                | 10     | 9    | 19    | one module has no Effect dependency and carries a header          |
| `process-env`                | 5      | 12   | 17    | `tui/src/icons.ts` reads terminal vars in a pure helper           |
| `extends-native-error`       | 0      | 1    | 1     |                                                                   |
| `global-console`             | 1      | 0    | 1     | the 54 eval-script sites are header-exempt                        |

## Slice mechanics

1. Prove the rule is on, then record the count it starts from. Both commands run
   from the repository root, so the config applies, and each must print nothing:

   ```sh
   rg -n '"effecttsgo/<rule>": "off"' oxlint.config.ts
   bunx oxlint --type-aware -f json packages > /tmp/lint.json
   rg -c '"code": "effecttsgo\\(<rule>\\)"' /tmp/lint.json
   ```

   The first command is what a plain-text count cannot tell you: a rule that is
   still `"off"` prints no diagnostics, exactly like a converted rule.

2. Convert every site. Rerun step 1 until the third command prints nothing.
3. Delete the rule's `"off"` line from `rules` in `oxlint.config.ts`.
4. Run `bun run check` from the repository root. Commit.

The line goes in the last commit of the slice, not the first: the first commit
that converts a site would otherwise fail `--deny-warnings` until the slice ends.
That is the ordering slices 14-16 used.

A site that must stay native gets `// oxlint-disable-next-line <rule> -- <reason>`
on the line above it. A file that collects several needs a header and a written
reason instead, as with the 119 exempt files.

## Rule notes

- **`prefer-effect-array` (1315).** The Effect functions are dual and take
  `(value, index)` with no array argument. Only 2 sites pass a third parameter and
  none passes `thisArg`, so arity is not a risk. `join` is different: the
  separator is mandatory, so write `Array.join(items, ",")`, and check the 68
  files for a `null` or `undefined` element, where native `join` renders an empty
  field.
- **`prefer-effect-string` (928).** `includes`, `startsWith`, `slice`, `trim` and
  `toLowerCase` behave the same. `repeat` with a negative count returns an empty
  string instead of throwing. `localeCompare` and `match` change shape.
- **`async-function` (353).** In source, `Effect.fn("Name")` for a span and
  `Effect.tryPromise` for the host call. In a convertible test,
  `it.effect("name", () => Effect.gen(function* () { … }))` replaces
  `it("name", async () => { … })`. A test file that imports a host double keeps
  `async` and carries the header, because `it.effect` runs on the test clock and
  the test fiber, which changes what the test proves about timing.
  The slice found most flagged test bodies to be methods of a Promise-shaped
  double or a `await makeHarness(…)` helper, which is the header case, not a
  conversion. Converted were the 13 sites that boot a Vitest instance: they call
  `withVitest` from `@ftrdotdev/pi-test-kit/node`.
  The 128 delegates source sites and the 26 test sites under the same paths
  cannot convert: every port they call resolves a promise in a released package,
  so the rule stops at that boundary and `docs/handoffs/effect-port-services.md`
  records the service-per-port follow-up.
- **`global-json` (140).** A production site that persists state uses the schema
  the repo already declares. A test that asserts on a fixture reads the raw string
  with one `Schema.decodeUnknownSync` at the top.
- **`node-builtin-import` (50).** `packages/delegates/test-support/platform.ts`
  already wraps `fs` and `path`; route the new sites through it or through the
  `FileSystem` the layer provides. `tracker/evals` runs in a vitest config with no
  runtime graph, so those files keep `node:fs` behind a disable with a reason.
- **`prefer-effect-record` (61).** `Record.keys` types the key union rather than
  `string[]`. A site that indexes with a computed `string` needs a decode or a
  guard, not a cast.

## The stale-header check

`packages/delegates/src/lint-headers.test.ts` reads every file that carries an
`imports no Effect module` header and fails when that file imports `effect`. It is
a new file, not a test added to `test-hygiene.test.ts`: that guard is scoped to
`PACKAGE_ROOT` and collects only `src` and `test-support`, so it would see 53 of
the 118 files and never `oxlint-plugins/`. `docs/effect-conventions.md` requires
the check: "a structural practice with no rule drifts on the next author".

## Verification

| Check                                                                    | Proves                                  |
| ------------------------------------------------------------------------ | --------------------------------------- |
| `rg -n '"effecttsgo/<rule>": "off"' oxlint.config.ts` prints nothing     | the rule is enabled, not converted      |
| `rg -c '"code": "effecttsgo\\(<rule>\\)"' /tmp/lint.json` prints nothing | the slice's rule count is zero          |
| `bun run lint`                                                           | no warning remains in any package       |
| `bun run lint:root`                                                      | `oxlint.config.ts` and the plugins pass |
| `bun run check`                                                          | format, typecheck, lint, tests, evals   |

Each commit ends at `bun run check` = exit 0. A slice that cannot reach zero in
one commit is too large: split it by package, as slices 14-16 already are.

## Risks

| Risk                                               | Where it shows                                    |
| -------------------------------------------------- | ------------------------------------------------- |
| `Array.join` renders a `null` element differently  | slice 15, 248 sites in 68 files                   |
| `String.repeat` stops throwing on a negative count | slice 14, 37 `repeat` sites                       |
| A converted test changes clock or fiber behaviour  | slice 16; the host-double rule keeps 29 files out |
| A header outlives its reason                       | the guard test from slice 1                       |
| `Record.keys` changes a key type                   | slice 13, 61 sites                                |
