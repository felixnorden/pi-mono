---
"@ftrdotdev/pi-delegates": minor
---

Add `@ftrdotdev/pi-delegates`, a durable agent-delegation extension on `@earendil-works/pi-durable` 1.6.0.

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
