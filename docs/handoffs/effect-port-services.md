# Wrap the delegates ports in services

The `effectNative` migration left `async-function` switched off for
`packages/delegates/src/{domain,runtime}/**`, `src/layers.ts` and
`test-support/**`. `oxlint.config.ts` holds the override. This note records why,
and what closes it.

## Why the rule stops there

The delegates domain is the Promise side of one port boundary. Every port it
calls resolves a promise, and the ports are released third-party interfaces:

| Port                       | Where                                       | Shape                                                                   |
| -------------------------- | ------------------------------------------- | ----------------------------------------------------------------------- |
| `Session.commit`           | `@earendil-works/pi-durable`                | `commit<T>(change: (tx: Tx) => T \| Promise<T>, context): Promise<T>`   |
| `Tx`                       | `@earendil-works/pi-durable`                | `createConversation`, `doc`, `getTask`, … return `Promise`              |
| `Harness`                  | `@earendil-works/pi-durable`                | `snapshot`, `entry`, `entries`, `waitForTask`, … return `Promise`       |
| `ToolRegistration.execute` | `@earendil-works/pi-durable`                | `execute(args, api, context): Promise<ToolExecutionResult \| ToolPark>` |
| `Models`                   | `@earendil-works/pi-ai/models`              | `getAvailableOfType`, `refresh`, … return `Promise`                     |
| `ViewPort`                 | `packages/delegates/src/domain/view.ts`     | mirrors `Harness` on purpose                                            |
| `SessionRuntime`           | `packages/delegates/src/runtime/session.ts` | `run(operation): Promise<A>`, built on `Effect.runPromise`              |

`runtime/session.ts` already bridges with `Effect.runPromise`, so the Effects
live inside the port and the domain drives them with `await`, exactly as the
extension does. Converting a domain function to `Effect.fn` today would put
`yield* Effect.tryPromise(() => port.call())` at every port call, with no error
channel and no interruption the released APIs accept.

## The target

One service per port. The domain takes the service from its context and returns
an `Effect`; the port's promise is wrapped once, in the layer that provides the
service, not at every call site.

```ts
export class DurableHarness extends Context.Service<
  DurableHarness,
  {
    readonly commit: <A>(change: (tx: Tx) => A | Promise<A>) => Effect.Effect<A, PortError>;
    readonly snapshot: <T extends JsonObject>(
      token: SessionDocToken<T>,
    ) => Effect.Effect<Readonly<T> | undefined, PortError>;
    readonly getTask: <R>(
      id: TaskId<R>,
    ) => Effect.Effect<TaskRecord<JsonValue, JsonValue, R> | undefined, PortError>;
  }
>()("@ftrdotdev/pi-delegates/runtime/harness-service/DurableHarness") {}
```

`commit` keeps its callback Promise-shaped: the transaction it hands out is a
`Tx` whose methods return promises, so the callback body stays `async` and the
header moves from the caller to the service layer's one file.

`ToolRegistration.execute` stays Promise-shaped, because the harness calls it.
The tool implementation builds an Effect and ends with `Effect.runPromise`, the
same edge `src/extension/**` uses.

## Steps

1. `packages/delegates/src/runtime/harness-service.ts`: `DurableHarness` over
   the open `Harness`, with a `Layer` that takes the harness. Proof:
   `runtime/session.test.ts` passes with the layer provided instead of the raw
   harness.
2. `packages/delegates/src/runtime/tx-service.ts`: the same for `Tx`, provided
   inside a commit callback. Proof: one `domain/orchestration` commit site reads
   through the service and its test passes.
3. `packages/delegates/src/runtime/models-service.ts`: `Models` as a service for
   `runtime/models.ts` to implement on. Proof: `runtime/models.test.ts` passes.
   The class's three `async` methods stay: they satisfy the released `Models`
   interface, so the class carries a header instead.
4. `domain/view.ts` and its `ViewPort` become Effect-returning. Proof:
   `domain/view.test.ts`, plus `domain/orchestration/review.test.ts` and
   `gates.test.ts`, which read through it. The same commit replaces the
   `packages/delegates/src/domain/**` glob with the eleven paths that still hold
   sites — the six orchestration modules, `run-records.ts`, `settlement.ts`,
   `toolkit.ts`, `toolkit.test.ts` and `workflow-section.test.ts` — so each later
   commit drops one path instead of narrowing a directory.
5. The six `domain/orchestration` modules, one commit each, largest first:
   `requests.ts` 22, `workflow.ts` 20, `control.ts` 15, `launch.ts` 11,
   `gates.ts` 9, `fanout.ts` 8. The counts include the commit callbacks step 7
   names, which stay `async`.
6. `domain/run-records.ts` 18, then `domain/settlement.ts` 1 and
   `domain/toolkit.ts` 1.
7. The sites that cannot convert, one header naming its interface, then delete
   the override block in the same commit:
   - the 29 `commit(async (tx) => …)` callbacks, which take a Promise-only `Tx`:
     `requests.ts` 8, `run-records.ts` 6, `fanout.ts` 5, `gates.ts` 4,
     `workflow.ts` 2, `launch.ts` 2, `control.ts` 2 — one header per file;
   - `runtime/mcp.ts` and `runtime/extensions.ts`, whose `execute`, `connect` and
     `section` callbacks are the harness's own;
   - `test-support/**`, which holds the promise-shaped doubles and seams, and the
     three test files under `domain/` and `runtime/`;
   - `src/layers.ts`, the composition root that opens the graph and hands a
     promise-shaped handle to the extension.

Steps 4-7 end with `bun run check` at exit 0 and one fewer exempt path. Steps 1-3
add a service and leave the override as it is: nothing converts until a domain
file takes the service.

Leave the block until its last site is named. A commit that converts a site while
the block still covers it is harmless, but the commit that names the last site and
deletes the block must land together: a rule that reports on a path with no
exemption fails `bun run lint`, which denies warnings.

## Cost

154 sites: 128 in 18 source files and 26 in test files, over 175 import edges
from `src/extension/**` and `src/presentation/**`. Steps 1–3 change no domain
file, so they can land before the domain work starts.
