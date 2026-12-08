# @ftrdotdev/pi-test-kit

Private, unpublished support code for the property tests in this workspace. The
package is never published: it has no `files` list and no `publishConfig`, and
the changeset `fixed` group does not name it.

The kit holds two things: the run policy every property passes explicitly, and
the subsumption checklist that decides when an example case may be deleted.

## Run and seed policy

- `PROPERTY_RUNS = 50` is used at every property call site. Each property passes
  it explicitly: `it.prop(name, arbs, fn, { arbitrary: { runs: PROPERTY_RUNS } })`.
  No options object, no environment variable, no per-file default, no pinned seed.
- A failure reports the run and shrink counts plus a replay token that
  reproduces the exact case. Reproduce from the token, not from a seed constant.
- `FALLBACK_RUNS = 25` is the only permitted override. It is pre-authorized once
  per package when the measured suite time exceeds the budget, and the reason is
  recorded. No property ships below 25 runs.
- Constraints live in the generator. A filter is admitted only with an
  acceptance floor of one half; exhaustion is a failure, never a silent pass.
- Generators are built once at module scope, so the evaluation loop only draws
  values.

## Harness policy

The runner configuration every package spreads is `src/vitest-config.ts`,
exported as `@ftrdotdev/pi-test-kit/vitest`. It carries only settings that must
be identical in all six packages. A package config spreads it and adds only
what it could not express without knowing its own directory: its name and its
test-bearing roots.

A test that must boot a real runner uses `src/vitest-node.ts`, exported as
`@ftrdotdev/pi-test-kit/node`. Its subpath keeps the runner out of the root
import, so a test that only wants `jsonText` does not load `vitest/node`.
`withVitest(options, (vitest) => effect)` closes the instance when the body
settles, on the failure path too, and defaults `watch` to `false`.

- The fragment owns the shared policy: `pool`, `isolate`, `restoreMocks`,
  `unstubEnvs`, `unstubGlobals` and the `exclude` set. The reason is the same as
  for the run budget: a setting that differs between packages is a setting
  nobody chose deliberately.
- A package that needs a different value writes it as one visible line after the
  spread. A silent override is the failure this fragment exists to remove.
- The fragment declares no project label, no test roots, no project list, no
  reporter shape, no coverage location and no timer policy. `reporters` is a
  root-only option that a project config silently ignores, and a workspace-wide
  `fakeTimers` would redefine `vi.useFakeTimers()` for every package to serve
  two tests. A test that needs a controlled clock states what it fakes at its
  own call site.
- The module imports nothing but types, so a config can import it without
  pulling runner machinery or Effect values into the config's module graph.
  `vitest-config.test.ts` pins both rules.

## Test doubles

`passthroughTheme` and `themeDouble(overrides?)` are the shared theme stand-ins.
`Theme` is a class with private fields, so no object literal is structurally
assignable to it: `themeDouble` holds the one cast in the workspace, and its
overrides state the members a subject reads beyond the passthrough set.

- The passthrough double declares only the members the workspace's subjects
  read. A member a subject does not read is deliberately absent, so a new
  dependency shows up as a type error.
- The kit's edge on `@earendil-works/pi-coding-agent` is a `devDependency` used
  by `import type` only. It is erased at build time, so the kit stays
  runtime-dependency-free apart from `effect`.

## Subsumption checklist

An example may be deleted only when **both** hold:

1. One named property's law fails if the behaviour that example pins breaks.
2. The example's payload lies inside that property's generator domain, including its boundary canaries.

Never qualifies: a specific incident payload; an exact glyph, pixel or default value; a schema or serialization contract; a deliberate domain rule. "The property is broader" is not sufficient. A property that cannot be made to fail once cannot licence anything.

## Shuffle runs

`bun run test:shuffle` runs the six unit projects three times, each with a
different order seed. The seeds live in `run-policy.ts` beside the property
budget (`SHUFFLE_SEEDS`), so the choice is reviewable in one place; the script
restates them because a shell command cannot read a TypeScript constant.

- What it answers: whether a test depends on an order another file wrote. A
  failure is reproduced by rerunning with the seed the run reported.
- It is not part of `check`. The gate stays fast; this run is the evidence that
  the unit projects can share workers (`isolate: false`).
- A fourth seed is a plan change, not an environment variable.

## Isolation precondition

The unit projects run without per-file process isolation: workers are reused, so
a module's state outlives the file that wrote it. A test file that writes module
state owes a reset, through a production API where one exists:

- Environment variables, globals and spies are the runner's job (`unstubEnvs`,
  `unstubGlobals`, `restoreMocks` in the fragment). A `finally` that puts them
  back is the bug, not the fix.
- Module-level caches need their invalidator in a `beforeEach`:
  `invalidateUsageCache()` in `packages/tui/src/ui/footer.test.ts` and
  `invalidateGitMetadata(cwd)` for every literal cwd a test caches under.
- A dependency's module global is saved at module load and put back in an
  `afterEach` (`getKeybindings()` / `setKeybindings()` in
  `packages/tui/src/vim/editor-host.test.ts`).
- A cache keyed by a unique temp directory per test is benign and needs no
  reset: the runtime cache in `packages/tui/src/runtime.ts` is keyed that way.

The eval project keeps `isolate: true`, so its files do not inherit this
obligation.

## Assertion dialect

One dialect per test file. A file imports exactly one runner module — `vitest`
or `@effect/vitest` — and asserts with exactly one surface: `expect`, the
effect-aware `assert`, or `node:assert`. `vi`, `describe` and `it` come from the
same module as the assertion surface; `@effect/vitest` re-exports the runner, so
a file that needs both a spy and the effect-aware assert imports both from it.
`bun:test` is gone from this workspace, and `node:assert` survives only in the
eval project. The rule exists because two dialects in one file leave a reader
unable to tell whether the difference is intentional; enforcement is this
paragraph plus `assertion-dialect.test.ts`, not a linter.

## Combinators

`textFrom(alphabet, { minLength, maxLength })` is the only shared combinator. It
was admitted when the second package needed the same rejection-free text
builder: generation draws alphabet indices, so it never rejects and never
exhausts. An alphabet lists graphemes, not code points, so a package that treats
a ZWJ sequence or an emoji-plus-selector as one unit lists that unit as one
entry. Anything else a package needs stays a Schema refinement or a
package-local generator.
