---
"@ftrdotdev/pi-delegates": patch
---

Give the durable ports one Effect service each, so the domain reads the harness
through a service and every commit crosses the bridge in one place. No public API
change: the tool results, refusal text, log lines, golden listings and commit
contents are unchanged, and the extension's entry points keep their promise
shapes.

`DurableHarness` owns the read side of the port and the borrowed committer,
`CommitService` runs a callback's Effect inside one released commit with a
`TxService` for that call, and `ModelsService` owns the host facade's three
reads. `SessionAccess` carries the live handle to a tool that was built before
any session existed. The package's `async-function` override block is gone: each
surviving promise sits behind one header naming the released interface it wraps
(`ToolRegistration`, `TaskDefinition`, `PromptSection`, `McpClientFactory`).

### The process boundary

A delegated run now executes in its own child process, one per run, with its own
session graph, store, registry, MCP connections and scheduler. The supervisor
keeps one control plane over `node:sqlite` and reaches a child over a unix socket
(named pipe on Windows). Control is durable: a control message is an outbox row
before it is a frame, the child applies it once by request id, and the applied
cursor resumes both ways after a crash. A lock file per run is the single-writer
marker and the orphan registry; a published heartbeat folds into the run row's
`last_seen_at` and never into a trace row, and three missed beats reap an idle
child, which a later action resumes from the recorded store.

The resolved launch plan is persisted with the claim, in the control plane and
without the provider credential, so a restarted supervisor can answer a child's
bootstrap: a run resumes from its own store instead of stalling because the plan
lived only in memory. Expiry is the supervisor's: an overdue gate or request is
marked expired at open and after a run reaches terminal.

Two config groups are new and are the supervisor's: `process` (`heartbeatMs`,
`controlAckTimeoutMs`, `idleMs` as the cap on the missed-beat window,
`handshakeTimeoutMs`, `spawnTimeoutMs` as the cold-start gate's budget,
`feedDepth`, and `childRuntime` — `inherit` for the host's own executable,
`node` or `bun` for a named runtime from `PATH`) and `retention` (`windowMs`). A child reads the file for its launch
defaults and takes no part in those decisions.

### Deployment note

`delegates-<sessionId>.sqlite` is no longer written. A session's prior store is
**not migrated and not read**: opening a session beside one logs exactly one
`store.legacy` line naming the old file and the new layout, then starts a fresh
control plane and resumes nothing. Nothing shipped reads the old file — this is a
hard cutover, not a migration — so an old store may be deleted by hand once its
runs are no longer wanted. Closed runs' per-run stores are pruned after the
retention window (thirty days by default), and a run's row and answer stay
readable after its store is gone.
