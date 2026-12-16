# pi-delegates roadmap

The first release ships durable delegation: three in-session tools, one prompt
section, `/delegates`, single launch, fanout, review, control, gates, skills,
scripted workflows, MCP servers and the inspector. Each section below names
deferred work and why it waits. The last section names what the design rejects;
that work is not deferred.

## Shipped

- **The process boundary.** A session runs as a supervisor plus one child
  process per run. The supervisor owns the control plane
  (`delegates-control.sqlite`), the one session socket and every decision:
  expiry, retention, admission, gates, requests and the settle bus. A child owns
  that run's own store, its lock file, its MCP connections, its execution
  environment and its scheduler. Control is durable through an outbox row, an
  applied record and an ack deadline, and a resume replays by cursor in both
  directions; a loss is a redelivery, never a lost message. A lock file makes the
  single writer visible, so a dead writer's lock is reclaimed and a live pid the
  spawn table does not hold is killed as an orphan. A closed run's store is
  pruned once its window closes. The store a session wrote before this change is
  named in one `store.legacy` line and left alone: this version does not migrate
  it and does not read it. Remaining gaps: a second _supervisor_ over one control
  plane would need a lease, and the Windows endpoint stays unproven by the suite
  (see [TESTING.md](./TESTING.md)).
- **Asynchronous launches.** A request accepts `execution: "detached"` and a
  launch returns the run id at claim, so a turn starts work and keeps going.
  Every run the caller still holds carries `noticePending` in its document; a
  detached launch sets it at claim, and a launch or control action sets it when
  it returns at its deadline. When such a run settles, one notice names it and
  starts a turn, exactly as a gate or request alert does. The coalescing window
  is one second, and `settledTaskId` keeps one run from being announced twice.
  Remaining gaps: a `delegate_wait` tool for the case where the agent has
  nothing else to do, and a workflow `wait` script tool that parks on a
  run-settled signal instead of polling `status`.
- **MCP servers.** The package reads `mcp.json` and, when the project is
  trusted, `.pi/mcp.json`, with the host's override rules. Only servers a
  registered definition references connect; an inline definition can use them
  but cannot bring one in. Each connection registers one extension
  `mcp:<server>` with the namespace `mcp__<server>` and one durable tool per
  visible server tool. A definition selects them by exact name or by a
  `mcp__<server>__<prefix>*` pattern; an unknown namespace fails the launch.
  `exposure` and `toolExposure` map to `callers` and `deferred`, and a selected
  tool auto-selects `codemode` or `tool-search`. A server that cannot connect
  degrades with one diagnostic and one aggregated warning; connects race a 10 s
  deadline and calls race the server's `timeout` and the run's cancellation.
  Bounded results are saved under the session directory. Remaining gaps: OAuth
  sign-in, resource tools, a per-run reconnect, config writes, and servers that
  other extensions register with `pi.registerMcpServer()`. Also open: an inline
  definition cannot reference a server that no registered definition does,
  because the referenced set is read at session start. Re-read
  `pi-coding-agent/dist/extensions/mcp/config.js` before trusting the merge.
- **Delegated-agent skills.** A definition declares `skills` by name; the binder
  adds the `skills` extension, the toolkit document records the names (version
  2), and the prompt section lists only the declared skills. A name that does
  not resolve fails the launch, and a stored name that stops resolving is
  refused with the missing list.
- **Questions from a delegate.** A child whose definition selects `questions`
  and `ask` can put one question to the user and park on the answer. The record
  is a session document keyed by conversation and call, with one index row
  written in the same commit. A wait attaches to both indexes and resolves on
  the commit, so the parent turn ends at the question. `delegate_control`
  `answer` and `decline`, and `/delegates:answer`, are the writes. A request
  expires after 24 hours, and a decided record is pruned 7 days after it was
  requested. What remains: a web control plane, `tools.ask` for workflow
  scripts, multi-question calls and multi-select answers. `gatedTool` still has
  the commit/park window that `ask` closes: a decision that lands between the
  gate's read and `requestGate`'s commit is lost for that call. The fanout
  admission loop still polls at 1000 ms; `docs/issues/fanout-latency.md`
  records it and it is unrelated to the wait.

## Durability and hosts

- **A project-local store.** `storePathFor` puts the SQLite file under the Pi
  sessions directory (`<sessionDir>/delegates-control.sqlite` plus one
  `runs/<runId>.sqlite` per run), a hashed slug away from the checkout it
  describes, while the sibling package keeps `.pi/subagents/` inside the
  project. Moving the layout to `<cwd>/.pi/delegates/<sessionId>/` needs the
  `.pi/mcp.json` trust gate, a fallback open of the old path for a session that
  is mid-upgrade, a documented `.gitignore` line, and the failure log and MCP
  result files moved with it. The coordinator index and every delegate store
  move together. `docs/issues/project-local-store.md` records the details.
- **Store migration between package versions.** Durable task and document
  migrations are supported today. A store migration between
  `@ftrdotdev/pi-delegates` versions is not, and the move to a control plane plus
  one store per run is a deliberate hard cutover: a session's earlier store is
  named once and left byte-for-byte where it is. Per-delegate hosting adds a
  coordinator index and one store per delegate, so a migration must version
  both and decide how legacy runs enter the new layout.
- **A second writer.** The single-writer question is closed from the outside:
  the supervisor is the control plane's only writer, each child is its own
  store's only writer, and a lock file carries that fact across a restart. What
  remains is two supervisors over one session, which needs a lease over the
  control plane and a decision about which process owns the socket; nothing
  needs it yet. A delegate host would read its store directly while the main
  process reads it through RPC or a read-only view, never read-write; a store
  lease would still be required so a respawn cannot race a live host.
- **Per-delegate retention.** The current layout prunes closed run stores once
  their window closes. A per-delegate host multiplies stores, so its retention
  command must discover the coordinator index and every delegate store, prune
  terminal stores, and keep parked or resumable ones.
- **Progress without an open Pi process.** Closing Pi pauses delegated work.
  A daemon needs the cooperation of the session file, which Pi owns. A
  per-delegate host can outlive Pi only after a supervisor, leases and the
  session-file ownership are settled; the first host slice stops its workers on
  shutdown, and a daemon that starts runs on its own remains the scheduled-launch
  item below.
- **Scheduled launches (cron and one-shot).** Nothing starts a run without a
  tool call. A timer surface needs a process that runs while Pi is closed, so
  it depends on the progress item above.

## Per-delegate hosts

- **One host and one store per delegate.** A delegate runs in its own worker
  thread or child process with its own `Harness`, `ManagedRuntime` and SQLite
  file. This is feasible with the current APIs: `Harness` and its SQLite
  storage do not need Pi's extension context, and `ModelRuntime.create` can
  rebuild the model list and auth from the agent directory. The new work is the
  RPC boundary, the coordinator index, store leases and the group claim. The
  main Pi process keeps a coordinator index that maps a run id to its
  store, host state and last read view; it never writes a delegate store. The
  host creates its model runtime from the agent directory with
  `ModelRuntime.create({ authPath, modelsPath })`, so built-in providers,
  `models.json` and stored auth work without a Pi extension context. Providers
  registered dynamically by other Pi extensions and virtual models are not
  visible until a model-registration RPC exists.
  - **Lifecycle.** Spawn at launch, one host per delegate. Exit at terminal or
    when the task parks on a gate, request or sleep; the coordinator respawns on
    resume, an answer, a gate decision or a settle retry. A per-store lease keeps
    two hosts from opening the same file.
  - **Isolation.** Choose worker thread or child process after a prototype.
    Worker threads are the cheaper isolation and share the process; child
    processes add crash and memory isolation. Effect has no process or thread
    pool: keep Effect fibers inside one `ManagedRuntime` per host and use
    `worker_threads` or `effect/process` only at the boundary.
  - **IPC.** Launch, control, status, gate decisions, request answers, usage
    records, settle events and logs cross the boundary. `pi.appendUsage`,
    `pi.sendMessage` and `ctx.ui` stay in the main process; the host sends the
    record or event and main performs the host action.
  - **Store layout.** One file per delegate, for example
    `<sessionDir>/delegates-<sessionId>/<hashed-run-id>.sqlite`; the exact name
    is settled in the design. The coordinator index is a separate store. The
    current single store becomes a legacy read-only view for sessions with old
    runs until an import or migration exists.
  - **Open constraint: groups.** A fanout, review or workflow claim currently
    writes the parent document and child task in one commit. Across separate
    stores that transaction cannot stay atomic. Decide between a
    coordinator-owned group store, an idempotent two-phase claim, or a lease
    that gives the coordinator the only write of the group document before it
    spawns children.

## Work items and authorization

- **Gate revocation after launch.** A committed toolkit cannot change. Removing
  a gate later is not supported, because the child's conversation already runs
  with the old rules.
- **Spend enforcement.** The package reports no spend. Budgets and goal limits
  are not enforced.
- **A live approval dialog.** Gates are committed records and parked calls.
  They are not interactive prompts inside a running delegate.

## Surfaces and observability

- **A wider failure log.** Version 1 writes one JSONL file per session, with a
  stable `code` and a 200-character `detail`. It adds no telemetry context, no
  trace links and no counters, because one sink has one reader. Log rotation
  waits until a session log reaches 5 MB.
- **Telemetry, metrics and trace links.** Version 1 writes the JSONL file and
  nothing else: no Effect logger, no `pi-telemetry` context, no counters and no
  span links. A second reader or a trace view is the trigger; until then it
  adds a failure mode without an audience.
- **A bounded status read.** A session status returns the newest 50 runs and
  prints how many it left out. A paging cursor, a wider bound and concurrent
  reads wait until sessions routinely exceed 50 runs. Per-delegate stores make
  this a merge across the coordinator index and each delegate store.
- **Progress inside the parent conversation.** A per-delegate host has an IPC
  event path; streaming partial child text into the parent turn is now a
  transport and render surface rather than a missing durable task event. It
  waits for a measured need.
- **A setup check.** `/delegates` lists runs and nothing else. No command
  reports the resolved registry, the config diagnostics, the coordinator and
  delegate store paths and the version verdict together, though the runtime
  records each part.
- **The CLI.** `pi delegates runs|lanes|gates|reviews|spend|diagnostics` would
  open the coordinator index, then each delegate store read-only, aggregate
  and reject writes.
- **Cross-store aggregation.** Every view currently reads one store.
  Per-delegate stores require the coordinator index to merge run, task and
  child rows across files; the store id becomes part of the view key.
  Cross-session aggregation still needs an order and a bound.
- **The panel.** A read-only local page over the coordinator view model,
  refreshed on an interval.
- **A live inspector.** Transcript paging and per-turn evidence are not in the
  first release.

## Agent definitions and toolkits

- **Scripted workflows inside a delegate.** A registered definition with
  `codemode: "runs"` runs a workflow launch: the child's model passes the
  script to durable's `codemode` tool, and a script gate parks the workflow on
  `script:<name>`. The lane cap binds `launch_many` groups only; `tools.launch`
  claims its child without admission. The script the model passes is trusted:
  the toolkit does not compare it with the launch script. What remains: a
  workflow language of the package's own, nested workflows (code mode is
  model-only), retry policies for a failed script, and a UI for script progress
  beyond `pi.live.nestedTools`.
- **Declarative definition files.** Definitions are exported objects passed to
  the factory. Version 1 has no definition file format and no reload command.
- **Loading Pi extension files per agent.** Agents select installed durable
  extensions by name. The package does not use jiti or package-manifest
  discovery.

## Isolation and execution

- **One runtime per host.** The session graph already uses a `ManagedRuntime`
  and services. A delegate host reuses that composition root; Effect fibers stay
  inside it, and the IPC boundary carries signals rather than an Effect runtime.
  Do not add a second layer style for the host.
- **A live task-graph watch.** The wait attaches to the gate index and the
  request index and resolves on a commit; a 5 s backstop re-checks after a
  missed push. A stream lifecycle replaces it only when a measured need
  appears.
- **A coordinator admission ledger.** Per-delegate stores break the one durable
  task count the current admission check reads. A semaphore is host-local. The
  coordinator needs a durable lane/session ledger or a lease per live host,
  shared across stores.
- **A cumulative spawn budget.** The admission caps bound live runs per lane
  and per session, not the total. A resumed run creates a new task each time,
  so one run can spawn without a counter. A per-run-tree cap needs a durable
  count in the coordinator store beside the worker index.
- **Per-part health entries.** One `RuntimeState` covers one host. The
  coordinator must aggregate host state and the log carries config diagnostics;
  a per-part health surface needs its own reader.
- **Worktrees per child.** Every child in a run shares one working directory.
  The package records no lane merge evidence.
- **Multi-repo runs.** A run uses one repository. Runs across several
  repositories are not supported.
- **Nested delegation.** `delegates-control` is not installed in the first
  release, so a definition that names it fails as an unresolved name.
- **A `delegate_wait` tool and a workflow `wait`.** `delegate_launch` waits up to
  `launchWaitMs` or returns at once with `execution: "detached"`; the settle
  notice then starts the next turn. A tool that blocks on one run is deferred
  until an agent has nothing else to do, because it holds the turn open. A
  workflow script has the same gap: it can read `status`, but it cannot park on
  a run-settled signal the way `gate` parks on a decision.

## Rejected by design

The design concept rejects this work, so it is not deferred and needs a new
design concept before it becomes a ticket.

- **Mandate, Policy and an authorization layer.** Authority is the agent
  definition plus its gate rules. There is no admission table, no mandate
  revalidation, and no policy version separate from the committed toolkit.
- **Source intake and work-item Tickets.** A run starts from a tool call, not
  from a Source admitted through a Trigger.
