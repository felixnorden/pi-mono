# The delegates ports as services

The `effectNative` migration once left `async-function` switched off for
`packages/delegates/src/domain/**`, `src/runtime/**`, `src/layers.ts` and
`test-support/**`. That override is gone. Every promise in the package is now met
at a module that owns a released interface, and nowhere deeper. This note records
what landed; the four services it names are the whole design.

## The four tags

| Tag (`src/runtime/…`)         | Owns                                                                                                                                                                                                                                                                                              | Binding                                                                                                                    |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `harness.ts` `DurableHarness` | The domain's read side of the durable port: `snapshot` (both session overloads and the conversation-id form), `getTask`, `conversation`, `abortTask`, `signal`, `waitForTask`, `inspect`, each `Effect<…, HarnessClosed \| HarnessFailure>`, plus `commit: Harness["commit"]` carried as a value. | `DurableHarnessLayer(harness)` requiring `DurableBridge`; `DurableHarness.make(harness, bridge)` for promise-land callers. |
| `commit.ts` `CommitService`   | The transaction boundary: `commit(committer, context, change)` takes the released committer and runs the domain Effect inside one commit, providing `TxService` for that call and unwinding the callback's own `E` unchanged through a private marker.                                            | `CommitServiceLayer` requiring `DurableBridge`; `CommitService.make(bridge)`.                                              |
| `commit.ts` `TxService`       | The released `Tx` for the duration of exactly one commit: one Effect member per promise member, the `doc`/`retireDoc` overloads keeping their discriminants, the two `void` mutators synchronous, and `configure` for the released helper that needs the transaction.                             | No layer — `Effect.provideService` inside the commit that created it.                                                      |
| `models.ts` `ModelsService`   | The host facade's three async reads, `checkAuth`, `getAvailable`, `getAllAvailable`, with `E = never` so a facade rejection stays the host's own value.                                                                                                                                           | `static make(host)` only, for `HostModelAdapter`; no layer.                                                                |

`DurableHarness` and `CommitService` are graph-internal nodes between the bridge
and the runtime, so `SessionSeams` gained nothing.

## The borrowed committer

`Harness.commit` is the released `SessionImpl` prototype method: its body reads
private fields through `this`, so an extracted `harness.commit` value throws when
called unbound. `DurableHarness`'s `commit` member is therefore a delegating
closure over the opened harness (`(change, context, options) =>
harness.commit(change, context, options)`), never a method reference, and no
commit site hoists `harness.commit` into a variable — a site that holds only a
runtime passes a closure, as `launch.ts` does. The package lint's type-aware
`typescript/unbound-method` run enforces this.

## The layer edge

`CommitServiceLayer` requires `DurableBridge` and performs the crossing inside
itself, so every commit keeps the bridge's abort signal and its closed-session
guard instead of losing them at the service boundary. Every commit site crosses
that way: `requests.ts` (8), `run-records.ts` (8), `fanout.ts` (7), `gates.ts`
(4), `control.ts` (2), `launch.ts` (2) and `workflow.ts` (2). The thirteen that
already crossed keep doing so; `workflow.ts`'s two gained the abort signal and the
guard they never had. A commit issued after close fails with `HarnessClosed`.
`bridge.ts` exports no classifier: the bridge mints `HarnessClosed`/`HarnessFailure`
itself and `CommitService` re-raises the callback's exit.

## The shrunk view port

`ViewPort` holds values only — `registry`, `skills`, an optional `mcpPresence` and
an optional `now` — with no `harness`, no `run` and no `snapshot`. `viewSession`,
`viewRun` and `declaredSkills` are Effects over `DurableHarness`, and a missing run
stays a defect. The read-only viewer's builder lives in `src/layers.ts`, the one
file allowed to build a layer, and mirrors `SessionHandle.run` by providing
`DurableHarness` from a fresh bridge per call, so a refused write closes its own
call's bridge and no other.

`buildSessionRuntime` is an `Effect.fn` that reads `DurableBridge` and
`DurableHarness` from the graph and runs the start-up `sweepRequests` inside the
assembly; the sweep builds its `CommitService` from the same bridge value, so the
assembly's requirement stays those two tags. `SessionRuntime`'s promise accessors
— `run`, `retry` and both `snapshot` overloads — keep their shapes for the
promise-land callers the extension and the presentation surfaces are.

A read inside a converted Effect goes through `DurableHarness`. The one
exception is a task phase: its runtime is the released `TaskRuntime`, whose
`snapshot`/`readSignal`/`context` members are invocation-bound promises, so the
phase wraps them in `Effect.promise` like any other released member crossing.

## Surviving suppressions

Each names the interface that forces the promise. Production periphery:

| File                                                              | Released interface                                                                                      |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `src/domain/orchestration/requests.ts`, `workflow.ts`, `gates.ts` | `ToolRegistration.execute`/`cancel`                                                                     |
| `src/domain/orchestration/fanout.ts`, `src/domain/run-records.ts` | `TaskDefinition` phases and `abort`                                                                     |
| `src/domain/orchestration/run-wait.ts`                            | the host-driven wait loop                                                                               |
| `src/domain/orchestration/workflow-section.ts`                    | `PromptSection.render` and the sandbox's promise members                                                |
| `src/runtime/extensions.ts`                                       | `PromptSection.render`, one line-scoped comment at the skills section                                   |
| `src/runtime/mcp.ts`                                              | `ToolRegistration.execute`, `McpClientFactory.connect`, `McpClientPort`, `McpOutputSaver`               |
| `src/runtime/observe.ts`                                          | no Effect dependency, so the header owns the `effectNative` set                                         |
| `src/layers.ts`                                                   | `openSessionRuntime`, `openReadOnlyRuntime` and the viewer's `close` — the promise-shaped session entry |

Doubles and seams:

| File                                                         | Shape it stands in for                      |
| ------------------------------------------------------------ | ------------------------------------------- |
| `test-support/seams.ts`                                      | the promise-shaped session entry            |
| `test-support/assertions.ts`                                 | the promise assertion helper                |
| `test-support/fake-doc-runtime.ts`                           | the document API and `LiveDoc`              |
| `test-support/fake-observations.ts`                          | the observation API                         |
| `test-support/stub-model-source.ts`, `stub-pi.ts`, `wait.ts` | the `Models` facade and the host's promises |

Test files: every file that drives one of those doubles carries one header naming
it — the `src/domain/**` and `src/runtime/**` suites (`control`, `fanout`, `gates`,
`launch`, `requests`, `review`, `run-wait`, `workflow`, `workflow-section`,
`run-records`, `settlement`, `skills`, `toolkit`, `view`, `bridge`, `commit`,
`config`, `execution-env`, `harness`, `log`, `mcp`, `models`, `models-service`,
`session`) and `test-support/{assertions,assertions,fake-doc-runtime,platform-layer,stub-model-source}.test.ts`.

## Follow-on

Effect 4.2.0 ships `effect/ai` with `McpClient` as a `Context.Service`,
`McpClient.stdio`/`http` with `layerStdio`/`layerHttp`, `McpClient.toolkit`, and
`McpServer` plus `McpSchema`. A later session could reimplement
`McpClientFactory`/`McpClientPort` as that service and delete `mcp.ts`'s header.
`mcp.ts` is left structurally ready for it — port and factory kept as interfaces,
tools built off them — but nothing here prepares, widens or tests that seam.
