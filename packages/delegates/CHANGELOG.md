# @ftrdotdev/pi-delegates

## 0.4.2

### Patch Changes

- b502f76: Add call-row previews to the delegate tools. `delegate_launch` names the launch
  kind, lane, agents, turn budgets, and task or script while the arguments stream
  in. `delegate_control` names its action and run, and `delegate_status` names its
  target. Long call text clips unless the row is expanded.
- 051e3b5: Pass skill metadata to delegated children through the bootstrap frame instead of
  importing `@earendil-works/pi-coding-agent` from a child process. Pi suppresses
  peer installation and supplies that package only inside its extension loader, so
  a spawned child could not resolve `domain/skills.ts` and exited before handshake.
  The host scans skills with Pi's `loadSkills` and gives the supervisor the
  metadata; the child receives only its run's declared skills. The consumer must
  supply that metadata (`SupervisorConfig.skills`/`SessionConfig.skills`), and the
  README and operations guide say so. A child that exits before boot, or a spawn
  that fails, now fails the claimed row immediately instead of leaving it queued;
  a pre-boot exit also runs the normal terminal reactions so a group member fails
  and a waiting workflow parent settles.
- Updated dependencies [147faf1]
  - @ftrdotdev/pi-tui@0.13.0

## 0.4.1

### Patch Changes

- 123b76b: Import the `@effect/platform-node` modules by subpath (`NodeSocket`,
  `NodeSocketServer`, `NodeChildProcessSpawner`) instead of the package barrel.
  The barrel re-exports `NodeRedis`, which imports the optional `redis` peer
  dependency at module load, so the extension failed to load when `redis` was
  not installed.

## 0.4.0

### Minor Changes

- ac8bd88: Refuse a delegated tool call whose path resolves inside a denied root, and add
  the `policy` config group that decides which roots those are.

  `policy.paths.deny` ships twenty-three roots (SSH, cloud, cluster and GPG
  material, stored logins, registry and database credentials, the gcloud and Azure
  CLIs' stores, any-depth `.env` files, direnv's `.envrc`, the `*.env` form,
  `*.pem`, `*.key`, and the agent directory's JSON files at the top level and
  nested) and `policy.paths.allow` ships three template names. A config entry extends a list, never replaces it, and an
  allow beats every deny. A registered definition may add roots; a nested launch
  inherits its parent's pair and cannot widen it.

  A refused call returns a blocked result naming the matched root, and the agent is
  told to ask for a narrower task. One `policy.refused` line records the run, the
  tool, the rule and the reason, never the path or the file's contents. The
  supervisor resolves the configured pair once when it builds its graph, records it
  in each claim's launch plan, and hands it to the child in the bootstrap frame, so
  a run parked across a restart keeps the rules it started under and an old plan
  row resumes under the shipped list. A group run records its opening pair in its
  own plan row too, so a member still queued when the supervisor restarts keeps
  that pair.

  The policy binds the model's `read`, `write` and `edit` through the tools' own
  path resolution, including `file://`, `~user`, lexical `..` and the read tool's
  fallback name variants. A delegated `bash` process is bound by the operating
  system: on macOS it runs under a generated `sandbox-exec` seatbelt profile, on
  Linux under `bwrap` with a fresh tmpfs over each existing denied directory and an
  empty file over each denied file, rebuilt before each bash call by an Effect-based
  scan. Existing allowed paths beneath a masked directory are bound back after the
  mask, and an unlistable directory is masked only when a deny root can match inside
  it. When the sandbox tool is missing, `bash` refuses to run and returns a blocked
  result instead of falling back to an unsandboxed shell. The network is not
  restricted, and on Linux a denied file whose parent directory is not masked and
  which is created after the scan (including while the shell runs) is not masked;
  both limits are documented in `OPERATIONS.md`.

  `policy.env` is new too: `inherit` (the default) hands the child the host's whole
  environment, and `allowlist` spawns it with `extendEnv: false` and exactly the
  ten names it lists plus the nine `PI_DELEGATES_*` values.

  A root must be absolute: it starts with `/`, `~`, `<agentDir>` or a drive letter,
  and the `~` or each token is followed by `/` or ends the root, so `~user/.ssh/**`,
  `<agentDir>x/*.json`, a second `<HOME>` token, Windows `..` traversal or a
  trailing `\` are refused by name instead of expanding into a path no one wrote.
  A launch refused for its definition's own root, or for a malformed `policy`
  config entry, writes one `policy.refused` line with `reason: "invalid"` and no
  `runId`, because no run exists yet.

  A delegated child now uses the endpoint its host resolved: the frame's `baseUrl`
  and headers reach the model the child asks for, so a gateway or private deployment
  works in the child and not only in the supervisor. The child also fills the
  frame's model into its own run input, the way a host launch does; without it a
  spawned child settled `no_model` before its first turn.

  A child's control stream now runs beside its task, so a settle, stop or steer
  message reaches a task that is waiting on a signal or a model turn. A finished
  child's settle is enqueued before the child is reaped, so a workflow script that
  waits on its sibling resumes instead of stalling.

- fbf1faf: Require Pi 1.8.0. The package now pins `pi-durable` 1.8.0, whose `pi-ai` pin the
  load check compares with the host.

  Report a delegate's model usage to the parent session with `pi.appendUsage()`,
  once per terminal task, so the footer and `/session` include subagent cost.
  The report reads Durable's per-conversation usage ledger, so compacted turns
  still count, and a resumed task reports only the usage added since the previous
  task. Runs written by an older package report once at the next start. The run
  document moves to schema version 6 and records the task and totals each report
  covers.

  Honor `"protocol": "2026-07-28"` from `mcp.json` when the package builds its own
  MCP client.

  Dependency bump: `@earendil-works/chord`, `pi-ai`, `pi-coding-agent`,
  `pi-codemode`, `pi-durable`, `pi-mcp`, `pi-schema` and `pi-tui` to 1.8.0. A run's
  parked call now returns the tagged `{ kind: "sleep", ... }` shape.

### Patch Changes

- d5f598e: Adopt `@ftrdotdev/effect-conventions` 0.1.2 and the `tsrs` type-aware lint
  engine, replacing the repository-local Oxlint plugin. No public API change.

  Services declare layers as module-level `<Service>Layer` and `<Service>TestLayer`
  bindings beside the tag, keep their shape inline in `Context.Service`, and use
  the shared Effect data-module aliases (`Arr`, `Str`, `Rec` and `Num`). The header
  and footer render services expose `make` factories for their synchronous mount
  seams, and `VimRouter` callers construct the service value where they need the
  value itself. `bun run doctor` checks the shared preset, the patched toolchain
  and the repository gate.

  Dependency bump: `@effect/tsgo` 0.78.0, `oxlint` 1.97.0, `oxfmt` 0.82.0,
  `typescript` 7.0.2, `tsrs` 7.1.0-rc.3 and the Effect packages 4.2.1.

- e82ac0d: Give the durable ports one Effect service each, so the domain reads the harness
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

- 2d69402: Turn on the `effectNative` preset and convert the tree, so `bun run lint` reports
  nothing under it. No public API change.

  The code now reaches for the Effect helper the rule asks for: `effect/Array`,
  `effect/String` and `effect/Record` instead of the platform's methods, `Schema`
  for a decode and an encode, `DateTime` and `Clock` for a timestamp, and `Console`
  for a line. The sites that cannot convert keep their platform call behind a
  one-line disable that names the interface they wrap — the pi host's callbacks and,
  here, the Promise-only `@earendil-works/pi-durable` ports.

  Dependency bump: oxlint 1.95, `@effect/tsgo` 0.74.2, effect 4.2.0, vitest 5.1.2.

- fbf1faf: Keep the usage start scan running after one run's ledger read or marker commit
  fails, and log the failing run id. A bad document no longer hides every later
  terminal run from the same scan.
- Updated dependencies [d5f598e]
- Updated dependencies [4ba2aae]
  - @ftrdotdev/pi-tui@0.12.0

## 0.3.0

### Minor Changes

- 252760f: A settle notice starts a turn. The orchestration agents observed on 0.2.x held
  their turn open with `bash sleep` and polled `delegate_status`, because the one
  signal they wait for could not wake them: `notifySettled` sent the message with
  `triggerTurn: false`, while gate and request alerts used `true`. A settle notice
  now starts a turn, exactly as those two do, and its last line names the next
  step instead of saying that nothing is required.

  The notice also reaches runs that no detached launch produced. The run document
  gains `noticePending`: a detached launch sets it at claim, and a launch or a
  control action sets it when it returns a run that is still unfinished. The
  settle watcher admits on that marker instead of `execution === "detached"`, so
  a `wait` launch that timed out and a control action that timed out now notify
  when the run finally ends. A control result that already carried the settled
  outcome commits the announced marker, so it does not wake a second turn once
  that marker lands, and a marker commit that fails is retried for three windows
  without a second notice. A v3 store opens as v4 and keeps its detached notices.

  The skill, the launch, control and gate references and the `delegate_launch`
  guidelines stop teaching the poll loop: an unfinished run means "keep the run id
  and end the turn", never `sleep` or a `delegate_status` loop. The manual test
  guide and the example walkthrough follow the same rule, and a docs-contract test
  fails on any agent-facing line that still teaches polling. `README.md` documents
  `execution` for the first time, and `docs/issues/settle-wake.md` records the
  evidence and the deferred `delegate_wait` tool.

### Patch Changes

- 43f2b2c: Retry a failed read on the Effect clock. `SessionRuntime.retry` runs one
  operation through `retryPromise`, so a transient failure in the wait loop or the
  gate watcher retries on the session's clock instead of dropping the check until
  the next push. The wait's deadline, abort racer and backstop stay on the host's
  timer port, and a test advances `TestClock` to prove the spacing without
  sleeping.
- Updated dependencies [80e3753]
  - @ftrdotdev/pi-tui@0.10.0

## 0.2.3

### Patch Changes

- 559b21e: Resume a failed or stopped run with a larger `maxTurns`. The budget now reaches the reused
  child conversation's agent document, so a run that failed `turn_limit` continues on the
  same conversation with fresh rounds instead of repeating finished work. The rule is
  raise-only, a run at the ceiling is refused because no larger value exists, and a group
  resume refuses a budget. A resume without a budget is unchanged. The failed launch answer
  names the budget and points at resume with `delegate_control`, and the skill, control and
  launch references document the override, the ceiling, the group limit and the answer form.
- 0d02c30: Hide the `Delegates` strip while the inspector is on and no delegation is live. The strip now
  mounts on the first non-zero counter — running, queued, waiting, a pending gate or a pending
  request — and unmounts when the work settles. The footer keeps `delegates idle · ctrl+space`,
  so the inspector stays discoverable while the box no longer takes screen space when idle.

## 0.2.2

### Patch Changes

- adeb832: Teach the skill the asynchronous half. `SKILL.md` gains a Detached runs section,
  the rule that a settle notice starts no turn and needs no reply, the status-line
  facts (`· detached`, `· turns N`, `failed (reason): detail`) and the waiting
  case of a group whose children run. The launch reference lists Detached
  execution in its contents and states the notice rule.

  `delegate_launch` now declares prompt guidelines, so the sizing rule, the
  split-or-raise advice, the skill pointer and the notice rule reach every session
  where the tool is active. Its budget schema states the 120-round default and the
  400-round ceiling.

## 0.2.1

### Patch Changes

- 4fd0168: Declare `pi.image` so the Pi package gallery shows the inspector screenshot on
  the package card.
- Updated dependencies [4fd0168]
  - @ftrdotdev/pi-tui@0.9.2

## 0.2.0

### Minor Changes

- Run delegates asynchronously. A launch accepts `"execution": "detached"` and
  returns the run id with its opening status at claim, so a turn can start more
  work while the child runs. When the runs settle, one status notice names them,
  the group and each child's parent; it starts no turn, while a gate or request
  alert still does.

  A run now carries a turn budget. `maxTurns` resolves from a fanout child, then
  the request, then the agent definition, then `defaults.maxTurns` (120), and every
  value is clamped to `caps.maxTurns` (400); `maxTurns: 0` still runs one round.

  A failed run keeps its reason. `delegate_status` prints
  `failed (turn_limit): 1 turn`, every failed run logs one `run.failed` line with
  `reason`, `retryable`, `remedy` and `detail`, and each scheduled durable retry
  logs one `run.retry` line. A scripted detached launch answers
  `{ run, answer: "", status: "queued" }`, and a v1 or v2 store opens as v3.

- 4fb9f00: Show the inspector's state in Pi's footer. The line reads `delegates off ·
  /delegates` while the inspector is off, `delegates idle · ctrl+space` while it is
  on and quiet, and names the live counters while work is pending. It follows the
  `/delegates` toggle, the restore at session start, and every publication; an
  unchanged publication writes nothing, and a reload or shutdown clears the line
  instead of leaving a stale one. A session that never enabled the inspector shows
  no line at all.

  The README screenshot is a Markdown image now, so npm renders it.

  The inspector shortcut now refuses with the same hint `/delegates:overlay`
  prints when the inspector is off. A silent key read as a broken one, while the
  real answer is `/delegates`.

  The `Delegates` box above the editor now stays mounted from activation to
  teardown instead of appearing only while work runs. An idle box reads `idle —
  ctrl+space`, so the first delegate launch no longer changes whether the box
  exists, only what it says. Zero counters no longer print, in the box or in the
  footer: both read the same formatter, so the two surfaces cannot drift.

### Patch Changes

- 0c040e3: Declare every host-provided peer with a `"*"` range, including
  `@earendil-works/pi-coding-agent`, as the other packages and Pi's package guide
  do. The exact `1.6.0` pin rejected a newer host for no runtime benefit: the load
  check already compares the host's `@earendil-works/pi-ai` against the version
  `pi-durable` pins, and Pi suppresses peer installation for managed packages. A
  plain `npm install` still resolves the peer, but no longer to one fixed version.
- Updated dependencies [a7f50b9]
  - @ftrdotdev/pi-tui@0.9.1

## 0.1.0

### Minor Changes

- b3c7f62: Turn the inspector on automatically after the first delegate launch in a TUI
  session. An explicit `/delegates` off stays off for later launches. Reload,
  resume and branch switch still restore an active inspector.
- 735b991: Add `@ftrdotdev/pi-delegates`, a durable agent-delegation extension on `@earendil-works/pi-durable` 1.6.0.

  The Review 4 minors were re-derived by a conformance audit; it added three missing example tests.

  Review 5 closed the documented launch call, the `/delegates` gate listing, the version guard, the
  admission reservation, per-child gate settlement and fanout resume.

  Add `codemode: "runs"` workflows: a `kind: "workflow"` launch runs the task script through durable's
  `codemode` tool, and the script reaches eight `runs` tools over a `WorkflowService`. A scripted child
  is owned by the workflow run task, inherits the workflow's lane, records `parentRunId`, and appears
  nested under the workflow. A `launch_many` child records the same parent and parks its approval gates
  under the workflow run. A script that steers a stopped child gets a refusal, not a thrown mistake.
  A model or thinking-level switch updates the host the script's children use. A restart replays the
  script from durable's journal and reattaches each nested call by key, so no child is duplicated, and
  `delegate_control resume` refuses a workflow run. The `codemode` field is owner-only, and `codemode`
  and `runs` are reserved extension names.

  A run document is version 2: an older one fills a missing mode with `single` and a missing parent
  with `null`, and keeps both when it already carries them. The session status prints the run mode
  and omits `single`, and `tools.status` refuses an unknown run. A restart with a pending script gate
  reuses the same gate document instead of refusing a duplicate. A failed open closes the session
  sandbox. The lane cap binds `launch_many` groups only, and the script the model passes is trusted
  rather than compared with the launch script.

  Add MCP servers: the package reads `mcp.json` from the agent directory and, in a trusted project,
  `.pi/mcp.json`, with the host's override rules. Only servers a registered definition references
  connect. Each registers one `mcp:<server>` extension and one durable tool per visible server tool,
  selected by exact name or a `mcp__<server>__*` pattern; `exposure` and `toolExposure` map to
  `callers` and `deferred`, and a selected tool auto-selects `codemode` or `tool-search`. Stdio and
  streamable HTTP transports expand `${NAME}` in `env` and `headers` and never run a command. A server
  that fails to connect degrades with one diagnostic and one warning; calls race the server's
  `timeout` and the run's cancellation, and a result over 20 KiB is cut with the full text saved
  under the session directory.

  Add questions from a delegate: a definition that selects `questions` in `extensions` and `ask` in
  `tools` gets a tool that commits one request document and parks. `delegate_control answer` and
  `decline` answer it, `/delegates:answer` does the same without the model, and `question` is optional
  because the injected message degrades to plain text. A request also ends the parent's wait: one
  attention racer over the gate index and the request index resolves on the commit, so a 600-second
  block becomes a follow-up turn. A request expires after 24 hours, `stop` cancels it, and a decided
  record is pruned 7 days after it was requested. The inspector, the overlay and `/delegates:list`
  name it; the log keeps ids only.

- 416472d: Add a live inspector: `/delegates` toggles a bordered status strip pushed from durable document observations, and `ctrl+space` opens a floating overlay with a parent/child run tree, pending gates, stop/approve/deny, and an `enter`/`i` detail expansion. Waiting children route approve/deny to the run that owns their gate; new gates send one UI warning and one parent-agent message from a session-level watcher, even while the inspector is off. Announced gates are session entries, so a reload does not repeat them. Finished rows show `took <duration>`; expanded detail is indented under a rule.

### Patch Changes

- 7b07d56: Name the inspector attach failure in the log.

  `@ftrdotdev/pi-delegates`: `describeFailure` unwrapped only `InspectorReadFailed`, so an
  `InspectorAttachFailed` produced an empty `detail` in the log. Both errors now
  unwrap, and the log names the attach failure's message.

- a4befb4: Document the declarative definition and gate contract in the shipped skill and
  source, and add a runnable gated fanout example.
- 5cc484c: Declare `@earendil-works/pi-ai` as a peer dependency with a `*` range, so the
  extension loader hands the extension the host's copy instead of installing a
  second one. The loader warns about the old dependency entry on every launch.
- f8094f4: Show the inspector overlay in the README, and point `homepage` at the package
  README instead of the monorepo root.
- Updated dependencies [891568b]
- Updated dependencies [9b1fcd6]
- Updated dependencies [eeb018a]
- Updated dependencies [81c4a61]
- Updated dependencies [f8094f4]
- Updated dependencies [305cdb7]
- Updated dependencies [36e53c0]
  - @ftrdotdev/pi-tui@0.9.0
