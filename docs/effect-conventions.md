# Effect conventions

The shared conventions live in the package guide:
[`node_modules/@ftrdotdev/effect-conventions/docs/effect-conventions.md`](../node_modules/@ftrdotdev/effect-conventions/docs/effect-conventions.md).
Read it before the first line of Effect code. The ten structural rules and their
fixes are in that package's `AGENTS.md` and `docs/rules/`; `oxlint.config.ts`
extends its `recommended` preset, and the gate denies warnings.

This file adds the repository's own decisions. Each rule names one exemplar:
copy its shape and names instead of inventing a variant.

The lint gate runs
`effect-tsgo --tsrs-lint oxlint --type-aware --deny-warnings` through the
patched toolchain. `bun run doctor` checks the pinned versions and the patched
Oxlint binding. Do not suppress a rule to reach a green gate: fix the
code, or record a path override with its reason in `oxlint.config.ts`.

## Build in this order

1. Read the editing package's `node_modules/effect/AGENTS.md` completely, then
   the package guide, then this file.
2. Name the result shape of the step. Choose an Effect error channel, a `Result`,
   or an `Option`.
3. Declare the service tag with its shape inline. Put the layer at module scope
   next to the tag.
4. Compose the layers in the package's `layers.ts`.
5. Test with a test layer.
6. Run the package checks and then `bun run check`.

## Import from the package root

Import each stable Effect module from `effect` as a namespace: `import { Result }
from "effect"`. Name the qualified type: `Result.Result<A, E>`,
`Option.Option<A>`, `Effect.Effect<A, E, R>`.

Import the Effect data modules under their aliases: `Array as Arr`,
`String as Str`, `Record as Rec`, `Number as Num`. The import then leaves the
global constructors in place and the alias marks where the module is used.

Do not import the namespace and the type under the same name, and do not rename a
type to hide the qualifier (`ResultType`, `Outcome`). Import an unstable module by
its path (`effect/FileSystem`) and list the path in `allowedUnstableApis` in
`tsconfig.json`.

## One name per kind of result

A layer is a module-level binding beside its service, named `<Service>Layer`,
`<Service>Layer(args)`, `<Service><Source>Layer` or `<Service>TestLayer`. It is
never a `static` member of the service class: `effecttsgo/no-static-layer-on-service`
owns the static half, and `layer-binding` owns the module-level name.

| You need                              | Name it                    | Exemplar                                                            |
| ------------------------------------- | -------------------------- | ------------------------------------------------------------------- |
| A layer that never varies             | `<Service>Layer`           | `TrackerStoreLayer`, `packages/tracker/src/core/store.ts`           |
| A layer that takes arguments          | `<Service>Layer(args)`     | `TuiConfigServiceLayer`, `packages/tui/src/config.ts`               |
| A layer for tests                     | `<Service>TestLayer(args)` | `TuiConfigServiceTestLayer`, `packages/tui/src/config.ts`           |
| The service value itself              | `static make(args)`        | `VimRouter.make`, `packages/tui/src/vim/vim-router.ts`              |
| A second way to bind the same service | `<Service><Source>Layer`   | `McpHostServiceAdoptLayer`, `packages/delegates/src/runtime/mcp.ts` |

Give a layer factory a default when its argument varies:
`TuiConfigServiceLayer(path = getConfigPath())`.

Use `make` only where plain `async` code needs the value and has no Effect
context to read it from. Everywhere else, provide the layer.

## The shape lives in the type parameter

A service shape is `Tag["Service"]`, and the shape lives inline as an object type
literal in the `Context.Service` type parameter. Alias the shape with
`Tag["Service"]` when a value interface is needed. Never declare a `…Service` or
`…Shape` interface for a tag's contract.

An exemplar with an inline shape: `TrackerStore`,
`packages/tracker/src/core/store.ts`. A named interface is for a value a service
carries or returns, not for the service itself: `LogSink`
(`packages/delegates/src/runtime/log.ts`), `ChromePort`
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

- `TuiConfigServiceTestLayer(TEST_PATH, mem.fs)` in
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

Name a parallel array `…ByIndex` (`tagByIndex`, `componentByIndex`). The name is
the signal the lint rule reads: every direct read of that name is a warning,
because a direct read types as possibly missing and a `?? ` default hides the
broken pairing.

## A span has a name, or it says it has none

| You need                                 | Use                           | Exemplar                                                                             |
| ---------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------ |
| A service method                         | `Effect.fn("Service.method")` | `Nudger.plan`, `packages/tracker/src/compaction/nudge.ts`                            |
| A helper inside a service method         | `Effect.fnUntraced`           | `midComponent`, `packages/tracker/src/compaction/settle.ts`                          |
| A value built once at layer construction | plain `Effect.gen`            | `SmartCompactionSettingsServiceLayer`, `packages/tracker/src/compaction/settings.ts` |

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

## A promise stops at the periphery

Work that meets an async-only interface is periphery work: a host callback, a
released package whose methods resolve promises, or a fake that stands in for
one. The promise stops in the module that owns the interface, and that module
carries one header or one override that names the interface it wraps.

A promise anywhere deeper is a defect. `async` inside the graph drops the typed
error channel, the interruption and the span the caller would get from
`Effect.fn`. When the graph needs such an interface, wrap it once in a service
the layer provides and call the service. A hand-built promise is a choice; an
interface's promise is not, which is why the rules treat them apart.

`oxlint.config.ts` lists the exempt paths with the reason for each.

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
