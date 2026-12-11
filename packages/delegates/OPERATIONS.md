# Operating pi-delegates

This page holds runtime details for operators. For install, configuration and
agent definitions, see [README.md](./README.md).

## Failure log

The package writes `<sessionDir>/delegates.log`, one JSON object per line. It
records harness reports, config diagnostics, unverified version notes, swallowed
tool and command errors, a launch with no host model, a control refusal for a
stale toolkit name, every wait outcome other than `settled`, every scheduled
durable retry, every failed run and every settle notice.

Nothing rotates the file. A session writes short lines, so it stays small. A log
that reaches 5 MB is a roadmap item, not a current behaviour.

### Fields

Each entry has `ts`, `level`, `code` and primitive fields. `level` is `debug`,
`info`, `warn` or `error`.

`code` is stable and dot-namespaced. The prefixes are:

- `report.<kind>` for a harness report.
- `config.<problem>` for a configuration diagnostic.
- `wait.<outcome>` for a launch wait that did not settle.
- `request.<kind>` for a request that is announced or aborted (`request.pending`, `request.cancelled`).
- `requests.<kind>` for the start-up prune (`requests.pruned`, `requests.prune_failed`).
- `inspector.*` for inspector observations, actions and notifications.
- `version.unverified`
- `command.viewer_failed`
- `command.answer_failed`
- `tool.not_ready`
- `launch.host_model_missing`
- `control.missing_names`
- `run.retry`, `run.failed` and `run.settled` for a run's lifecycle.
- `settle.notify_failed`, `retry.observer_failed` and `settle.scan_truncated`
  for the observers' own narrow failures.
- `settle.skipped` for a settle delivery the plane itself closed.
- `usage.report_failed` for a child-usage report that failed.

### Run lifecycle codes

- `run.retry` — `warn`: one warning per scheduled retry attempt, so a retried
  generation leaves as many lines as attempts were scheduled (durable's own
  retry). Fields: `runId`, `attempt`, `at`, `detail`.
- `run.failed` — `error`: exactly one line per failed run. Fields: `runId`,
  `reason`, the canonical 200-character `detail`, `retryable` (derived from the
  observed retry count) and `remedy` (`relaunch`, `narrow` or `fix_config`). A
  fanout or review group writes no second line: the failed child writes its own.
- `run.settled` — `info`: the headless settle notice, one line per coalesced
  batch. Fields: `runs`, `detail`.
- `settle.skipped` — `info`: exactly one line per delivery pass that closed
  settle rows instead of delivering them, because the recipient run was already
  terminal. Fields: `count`, `recipients` (comma-joined run ids) and `reason`.
  The plane is the backstop, so each row is marked delivered and the pass never
  repeats it.
- `settle.notify_failed` — `warn`: the host refused a settle message
  synchronously, so its rows stay pending for the next window, or the announced
  marker did not commit. The settle watcher retries a failed marker for at most
  three windows without repeating the notice; past that the row is left to the
  start scan. A marker a launch or a control result writes is best effort: it
  logs once and never fails that call. `pi.sendMessage` is fire-and-forget, so a
  later rejection is not visible here.
- `retry.observer_failed` — `warn`: the retry observer could not start; no retry
  is counted in that session.
- `settle.scan_truncated` — `info`: the start scan looked at the newest 200 run
  ids only, and `omitted` names how many it skipped.
- `usage.report_failed` — `warn`: the usage reporter could not start, scan, read
  a child ledger or commit its marker, or the host refused one record. A failed
  read or commit leaves the run for the next start; a refused record is logged
  once and skipped. Fields: `runId` when a run is known, plus `error` and
  `detail`.
- `retention.pruned` — `info`: exactly one line per prune pass that removed a
  closed run's store file, its trace rows, its run-to-store row and its lock
  file, so a pass over many runs is still one line. The pass runs when the
  supervisor opens and again after a run reaches terminal, debounced on the
  Effect Clock so a burst of terminals is one pass. `retention.windowMs` in
  `delegates.json` (`2592000000`, thirty days) is how long a closed run's store
  stays after its terminal fact, and the run's row keeps its rollup. Fields:
  `count`, `runIds` (comma-joined).
- `retention.path_mismatch` — `warn`: exactly one line per pass that kept a row
  whose recorded store path differs from the path its run identity derives. A
  damaged record cannot delete another run's store, so the row is kept with its
  files. Fields: `count`, `runIds` (comma-joined).
- `retention.kept` — `info`: one line per kept reason per pass, never one per
  row. `reason` names the guard that held: `not_terminal`, `no_store`,
  `window_open`, `in_spawn_table`, `settle_undelivered`, `control_undelivered`,
  `lock_held`, `lock_unreadable` or `remove_failed`. Fields: `reason`, `count`, `runIds`
  (comma-joined).

`detail` holds the error message, at most 200 characters. It is for a person to
read. No code path parses it or classifies state from it. A failure detail keeps
both ends — 120 characters from the head, then `...`, then the tail — because a
provider error leads with the status that matters.

An entry never holds the request, the task text, an answer, a prompt or a
command.

### Guarantees

- A broken log path never fails a call. The write is dropped.
- A logger never throws.
- `detail` is display text, not machine-readable state.

## Session store

The session store is at `<sessionDir>/delegates-<sessionId>.sqlite`. The Pi
process that owns the session is the only writer. No shipped command opens the
store. [`openReadOnlyRuntime`](./src/runtime/session.ts) opens a store read-only
and runs no task.

There is no cross-process locking and no store takeover. The roadmap covers a
second writer, retention and migration between package versions.

## Composition

One session is one Effect layer graph, built in one scope by
[`src/layers.ts`](./src/layers.ts). The order is seams, then harness, then
bridge, then the harness and commit services, then runtime. `makeSessionSeams` provides the seven environment-specific
services that `SessionSeams` ([`src/runtime/handle.ts`](./src/runtime/handle.ts))
lists: `StorageService`, `ClockService`, `TimersService`, `LogSinkService`,
`ModelSourceService`, `SkillsCatalogue` and `McpHostService`. A seam is a tag
whose binding is environment-specific.
[`docs/effect-conventions.md`](../../docs/effect-conventions.md) holds the layer
and naming rules. A doubled seam
(`SeamDoubles` in [`src/layers.ts`](./src/layers.ts)) replaces the production
default in place, so a test builds the same graph the entry does and every other
seam stays production. The harness opens the store and runs the tasks. The bridge
is the one path every harness call takes. The runtime is the session's public
value: the store, the harness, the bridge and the effects a call site reads.

The supervisor's open runs in one order, and
[`openSupervisorRuntime`](./src/layers.ts) is the only caller.
A supervisor that closed left its children gone, so the next one sweeps the
session directory's stale sockets, opens the control plane, runs
`Children.sweepOrphans`, and then one `SettleBus.pass`. The sweep reads the
`<store>.lock` files the children wrote, not the run rows: it reclaims a lock
whose pid is dead with one `lock.reclaimed` line, and it kills every live pid
its spawn table does not hold with one `orphan.reaped` line. It adopts nothing,
so a live pid a restart did not start is a process holding a store lock and
goes. The settle pass then enqueues whatever an applied-control cursor never
reached. Neither pass spawns a child: a run is answered from the plane at open,
and its child comes back on the first read or action that needs one.
`openSessionRuntime` owns the session graph. It returns a `SessionHandle`
([`src/runtime/handle.ts`](./src/runtime/handle.ts)), which holds `runtime`,
`run` (one effect inside the graph's context) and `close`. The extension entry
keeps the current handle in a `Ref` and never holds the `ManagedRuntime`. `close`
is that runtime's `dispose`. `closeWithin`
([`src/extension/revocation.ts`](./src/extension/revocation.ts)) bounds the wait,
and `close` can be awaited twice.

Two tags live inside the graph and name no seam: `DurableHarness`
([`src/runtime/harness.ts`](./src/runtime/harness.ts)) is the read half of the
harness port plus the borrowed committer, and `CommitService`
([`src/runtime/commit.ts`](./src/runtime/commit.ts)) is every commit, with
`TxService` provided for one call. `CommitService.layer` requires
`DurableBridge`, so each commit crosses the bridge inside that layer and keeps
its abort signal and its closed-session guard. `SessionSeams` is unchanged: the
harness and the bridge are not environment-specific bindings, and a test that
instruments the harness replaces its graph binding through the graph overlay, not
through a seam field.

The inspector does not join the graph. `openInspectorActivation`
([`src/layers.ts`](./src/layers.ts)) builds `Inspector.layer` fresh in its own
`Scope` through `handle.run`, so a keypress after a teardown gets a new instance
whose `finish` has not run. `teardownActivation`
([`src/extension/inspector-command.ts`](./src/extension/inspector-command.ts))
closes the overlay, unmounts the strip, runs the remaining sinks, interrupts the
subscription, then closes the activation's scope.

`src/layers.ts` is the only file that builds the session graph. It defines no
service construction of its own: each service defines its own layer as a static
member (`ClockService.layer(now)`, `McpHostService.layer(options)`,
`McpHostService.adopt(host)`). The file merges those layers with the
graph-internal `SessionCore`, the bridge, the harness service, the commit service
and the runtime layer, and it is the only production file that holds a
`ManagedRuntime`. `test-support/platform.ts` holds its own for the platform
helpers.

A new seam costs seven edits under `src`, plus one in the test fixture. Add a
member to `SessionSeams` ([`src/runtime/handle.ts`](./src/runtime/handle.ts)), a
field to `SessionConfig` and one to `SeamDoubles`, a line to `makeSessionSeams`
(all three in [`src/layers.ts`](./src/layers.ts)), a field to `HarnessParts` and
one to `SessionRuntime`, and a line to `buildSessionRuntime` (all three in
[`src/runtime/session.ts`](./src/runtime/session.ts)). The fixture helper
`test-support/seams.ts` names the new field so a test can double it.
