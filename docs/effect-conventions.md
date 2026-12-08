# Effect conventions

These rules apply to every package that uses Effect. No linter or type checker
enforces all of them, so read this file before you write Effect code.
"What checks each rule" names the rules that fail the build.

The library guide is `node_modules/effect/AGENTS.md`. Read it first. This file
adds the repository's own decisions. Each rule names one exemplar: copy its shape
and names instead of inventing a variant.

## Build in this order

1. Read `node_modules/effect/AGENTS.md`, then this file.
2. Name the result shape of the step. Choose an Effect error channel, a `Result`,
   or an `Option`.
3. Declare the service tag with its shape inline. Put the layer next to the tag.
4. Compose the layers in the package's `layers.ts`.
5. Test with a test layer.
6. Run the package checks and then `bun run check`.

## Import from the package root

Import each Effect module from `effect` as a namespace: `import { Result } from
"effect"`. Name the qualified type: `Result.Result<A, E>`, `Option.Option<A>`,
`Effect.Effect<A, E, R>`. The qualifier is the module name, so `Effect.Effect` and
`Result.Result` follow one rule.

Do not import the namespace and the type under the same name. TypeScript rejects
it. `import { Result } from "effect"` plus `import type { Result } from
"effect/Result"` reports `Duplicate identifier 'Result'`, and `import type {
Result } from "effect"` imports the namespace, so `Result<A, E>` reports `Cannot
use namespace 'Result' as a type`.

Do not rename a type to hide the qualifier (`ResultType`, `Outcome`). That is a
second name for one concept. A module that names a type and calls no function
still imports the namespace and writes the qualified type.

Import an unstable module by its path (`effect/Arbitrary`, `effect/FileSystem`)
and list the path in `allowedUnstableApis` in `tsconfig.json`.

## One name per kind of result

Define a service's layer as a static member next to the tag, in the service's own
module.

| You need                              | Name it                  | Exemplar                                                        |
| ------------------------------------- | ------------------------ | --------------------------------------------------------------- |
| A layer that never varies             | `static readonly layer`  | `TrackerStore.layer`, `packages/tracker/src/core/store.ts`      |
| A layer that takes arguments          | `static layer(args)`     | `TuiConfigService.layer`, `packages/tui/src/config.ts`          |
| A layer for tests                     | `static layerTest(args)` | `TuiConfigService.layerTest`, `packages/tui/src/config.ts`      |
| The service value itself              | `static make(args)`      | `VimRouter.make`, `packages/tui/src/vim/vim-router.ts`          |
| A second way to bind the same service | `static <source>(args)`  | `McpHostService.adopt`, `packages/delegates/src/runtime/mcp.ts` |

Give a layer factory a default when its argument varies:
`TuiConfigService.layer(path = getConfigPath())`.

Use `make` only where plain `async` code needs the value and has no Effect
context to read it from. Everywhere else, provide the layer.

## The shape lives in the type parameter

A service shape is `Tag["Service"]`, and the shape lives inline in the
`Context.Service` type parameter. Alias the shape with `Tag["Service"]`. Never
declare a `…Service` or `…Shape` interface for a tag's contract.

An exemplar with an inline shape: `TrackerStore`,
`packages/tracker/src/core/store.ts`. An exemplar that carries a value type:
`StorageService`, `packages/delegates/src/runtime/storage.ts`.

A named interface is for a value a service carries or returns, not for the
service itself: `LogSink` (`packages/delegates/src/runtime/log.ts`), `ChromePort`
(`packages/tui/src/chrome/port.ts`).

## One composition root per package

Every package that composes a graph has one `layers.ts`:
`packages/delegates/src/layers.ts`, `packages/tui/src/layers.ts` and
`packages/tracker/src/layers.ts`. It imports the services, merges their layers,
and defines no service construction of its own. `packages/inquiry` supplies its
three tags per call, so it has none.

Only the composition root turns a layer into a service context (`Layer.build`,
`Effect.provide(layer)`, `ManagedRuntime.make`), and only the composition root
holds a `ManagedRuntime`. A call site receives the context through a handle. A
call site never asks a module for a layer and never provides services itself.

A tag that needs the graph to exist first lives in a module that does not import
the composition root, and only the tag's layer stays in the root. Example:
`SessionCore` in `packages/delegates/src/runtime/handle.ts`.

## Environment-specific bindings are test layers

A service whose binding varies by environment (a file path, a clock, a store, a
host) takes that binding as a layer argument. A test replaces the binding with a
layer. A test never builds the service by hand.

- `TuiConfigService.layerTest(TEST_PATH, mem.fs)` in
  `packages/tui/src/config.test.ts`.
- `packages/delegates/OPERATIONS.md` lists the seven bindings a session graph
  takes, and the edits a new one costs.
- Package test rules: `packages/delegates/TESTING.md`.

## Model an outcome, not a boolean pair

| You need                                          | Use                             | Exemplar                                                                      |
| ------------------------------------------------- | ------------------------------- | ----------------------------------------------------------------------------- |
| A step that succeeds with a value or refuses      | `Result.Result<Value, Failure>` | `resolveItem`, `packages/tracker/src/core/store.ts`                           |
| A call that is accepted or refused with a message | `Result.Result<Params, string>` | `TrackerCallValidation`, `packages/tracker/src/presentation/tool-metadata.ts` |
| A lookup that may find nothing                    | `Option.Option<Value>`          | `selectSubject`, `packages/tracker/src/compaction/candidate.ts`               |
| An optional parameter, field or one-branch cursor | `undefined`                     | `ItemReadiness.id`, `packages/tracker/src/core/domain.ts`                     |

Never declare an `{ ok: true } | { ok: false }` union: that is `Result`. A JSON
field keeps `undefined`, and the boundary converts with `Option.getOrUndefined`.

## Guard an index the compiler cannot see

| You need                                         | Use                 | Exemplar                          |
| ------------------------------------------------ | ------------------- | --------------------------------- |
| A value at an index that the same walk validated | `at(values, index)` | `packages/tracker/src/core/at.ts` |

`noUncheckedIndexedAccess` cannot see that two arrays come from one walk, so
`values[index]` types as possibly missing. Do not assert it with `!`, and do not
add a guard for a branch the types already exclude: pass the narrowed value in.
Where a branch does exist, put the guard there. Where the pairing is the
invariant, call `at`, which throws on an index the array does not hold. One name
for this shape: `at`, from one module.

## A span has a name, or it says it has none

| You need                                 | Use                           | Exemplar                                                                             |
| ---------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------ |
| A service method                         | `Effect.fn("Service.method")` | `Nudger.plan`, `packages/tracker/src/compaction/nudge.ts`                            |
| A helper inside a service method         | `Effect.fnUntraced`           | `midComponent`, `packages/tracker/src/compaction/settle.ts`                          |
| A value built once at layer construction | plain `Effect.gen`            | `SmartCompactionSettingsService.load`, `packages/tracker/src/compaction/settings.ts` |

A layer initializer is not a method and gets no span of its own.

## One constructor per variant

An in-memory tagged union puts its variants in one constructor object next to the
type, so each payload is built in one place: `SETTLE_DECISION`
(`packages/tracker/src/compaction/settle.ts`) and `BOUNDARY_OUTCOME`
(`packages/tracker/src/compaction/boundary.ts`). Build the value through the
constructor; never repeat a variant's literal shape.

A `Schema` is for a value that crosses a boundary: persisted state, tool details,
eval case files (`packages/tracker/evals/case-file.ts`). A union that never
leaves the process needs the constructor object, not a schema.

## Branch on a closed union with `Match`

A `switch` that returns a value from every case cannot prove the case list is
complete. `Match` can: `Match.exhaustive` fails the typecheck when a variant has
no arm.

| The union is                | Write                                                                        | Exemplar                                                           |
| --------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| a string union on a field   | `Match.value(x.field).pipe(Match.when("a", …), …, Match.exhaustive)`         | `textFor`, `packages/delegates/src/domain/orchestration/launch.ts` |
| an object union with `kind` | `Match.value(x).pipe(Match.discriminators("kind")({ … }), Match.exhaustive)` | `resolveItemOrError`, `packages/tracker/src/core/store.ts`         |
| a union with `_tag`         | `Match.valueTags(x, { Tag: handler, … })`                                    | `machine.ts`, `packages/inquiry/src/core/machine.ts`               |

An object arm receives the narrowed variant, so read its payload from the
argument instead of repeating the discriminant test.

End a closed union with `Match.exhaustive`. Never add `Match.orElse` or
`Match.otherwise` to it: the fallback arm swallows the next variant. Use those
arms only when the domain is open, such as a prefix test.

Keep `switch` for side-effect dispatch, where every arm returns `void`, and for a
module that has no Effect dependency. Keep `if` or `Result.isSuccess` for two
outcomes.

## Retry on the `Clock`, not on a timer port

A retry policy is a `Schedule` on the Effect `Clock`:

```ts
Effect.retry(probe, { schedule: Schedule.spaced(Duration.millis(everyMs)), times });
```

The helper `retryEffect` in `packages/delegates/src/runtime/retry.ts` wraps
that shape. A test advances `TestClock`, so it proves the delay without
sleeping (`packages/delegates/src/runtime/retry.test.ts`).

A Promise boundary reaches the same policy through `SessionRuntime.retry`
(`packages/delegates/src/runtime/session.ts`), which runs `retryPromise` on the
session clock. The wait loop uses it for a failed check
(`packages/delegates/src/domain/orchestration/run-wait.ts`) and the gate
watcher for a failed alert pass
(`packages/delegates/src/extension/gate-alerts.ts`). Both take the shared
`READ_ATTEMPTS`/`READ_RETRY_MS` policy from the same module.

The host's `Timers` port stays for a wait the host drives: a deadline, an abort
racer, or a backstop that fires once. Do not put a retry delay in both places
for one loop.

## Where a `Promise` may sit

Effect code runs inside the boundary. A `Promise` appears only at a port that
resolves one, and the repo names those ports:

- The pi host's callbacks: `pi.on`, a tool's `execute`, a section's `render`,
  and the extension entry points they live in. `oxlint.config.ts` stops
  `async-function` and `new-promise` at `packages/*/src/extension/**`,
  `tracker/src/index.ts`, `tui/src/index.ts` and `tui/src/ui/preview.ts`.
- The released `@earendil-works/pi-durable` interfaces: `Session.commit`, `Tx`,
  `Harness` and `ToolRegistration.execute`. The delegates domain and runtime are
  that boundary one level down, and `runtime/session.ts` bridges with
  `Effect.runPromise`. `async-function` stops there; `new-promise` does not,
  because a hand-built promise is a choice and a port's promise is not.
- A test that drives a Promise-shaped double keeps `async` under a one-line file
  header that names the double.

Anywhere else an `async` function is a defect: use `Effect.fn` for a reusable
function, and `Effect.gen` for a body consumed once. Do not wrap a port in
`Effect.tryPromise` at the call site to satisfy the rule. Wrap it once, in a
service the layer provides: `docs/handoffs/effect-port-services.md` holds that
plan for the delegates ports, and deletes the override when it lands.

## Test a law with an `Arbitrary`

Use a property test when the claim holds for every input of a pure function: a
round trip, an invariant, or a refusal. Use an example test for one branch, one
message, or one wiring.

- Write `it.prop("law", { input: someArbitrary }, ({ input }) => { … },
  { arbitrary: { runs: PROPERTY_RUNS } })`. Import `it` from `@effect/vitest`
  and `PROPERTY_RUNS` from `@ftrdotdev/pi-test-kit`. Exemplar:
  `packages/tracker/src/core/deps.test.ts`.
- Build a generator from a `Schema` with `Arbitrary.schema`, then compose it with
  `Arbitrary.map`, `Arbitrary.all` and `Arbitrary.array`. Exemplar:
  `packages/tracker/test-support/generators.ts`.
- Declare a generator at module scope. The evaluation loop only draws values.
- Put a generator in `test-support/`, not in `src/`. The package ships `src`
  wholesale, so a co-located generator would publish test-only code.

## What checks each rule

| Rule                                                     | Checked by                                                                            |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| No `{ ok: true } \| { ok: false }` union                 | `effect-conventions/no-ok-union`, error (`oxlint-plugins/effect-conventions.ts`)      |
| A reusable Effect function gets a span                   | `effecttsgo/effect-fn-opportunity`, error (`oxlint.config.ts`)                        |
| A literal union that crosses a boundary gets a schema    | `effecttsgo/type-union-to-schema-union`, warning                                      |
| One layer name per kind of layer                         | `effect-conventions/layer-naming`, warning (a variant name such as `testLayer`)       |
| Inline service shape, one `layers.ts` per package        | review against this file, and `bun run lint` for the Effect presets                   |
| No deep import of `Result`, `Option`, `Effect`, `Schema` | `effect-conventions/no-deep-effect-import`, warning                                   |
| One constructor object per exported `kind` union         | `effect-conventions/union-constructor`, warning (`packages/tracker/src`)              |
| `Option` only where the caller branches                  | review against this file; the check needs inferred types                              |
| A value-returning switch on a tagged union               | `effect-conventions/match-over-switch`, warning; a test file is exempt                |
| No `!` and no redundant `as` outside a test              | `typescript/no-non-null-assertion`, `typescript/no-unnecessary-type-assertion`, error |
| User-facing words                                        | `packages/tracker/src/presentation/vocabulary.test.ts`                                |
| Code, docs and evals still pass                          | `bun run check`: format, package and root typecheck, lint, root lint, test, evals     |
| No lint warning remains                                  | `bun run lint` and `bun run lint:root`, both with `--deny-warnings`                   |
| A `Promise` only at a host or a released port            | `effecttsgo/async-function`; the `overrides` in `oxlint.config.ts` name each path     |

Add a rule to `oxlint-plugins/effect-conventions.ts` in the same change as the
practice it protects. A structural practice with no rule drifts on the next
author.
