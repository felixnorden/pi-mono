# Effect conventions

These conventions apply to every package that uses Effect. No linter or type
checker enforces them, so read this file before you write Effect code.

The library guide is `node_modules/effect/AGENTS.md`. This file adds the
repository's own decisions. Each rule names one exemplar: copy its shape and
names instead of inventing a variant.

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
