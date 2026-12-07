# @ftrdotdev/pi-delegates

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
