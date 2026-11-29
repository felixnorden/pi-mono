# Operating pi-delegates

This page holds runtime details for operators. For install, configuration and
agent definitions, see [README.md](./README.md).

## Failure log

The package writes `<sessionDir>/delegates.log`, one JSON object per line. It
records every harness report, every config diagnostic, an unverified version
note, a swallowed tool or command error, a launch with no host model, a control
refusal for a toolkit name that no longer resolves, and every wait outcome other
than `settled`.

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

`detail` holds the error message, truncated to 200 characters. It is for a
person to read. No code path parses it or classifies state from it.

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
