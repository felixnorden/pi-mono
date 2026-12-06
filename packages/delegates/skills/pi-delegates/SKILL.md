---
name: pi-delegates
description: Runs delegated tasks in durable child conversations and controls the resulting runs. Use when work should run in a separate agent context, when independent tasks can run in parallel, when a delegated run waits on an approval gate, when checking, stopping or resuming delegated runs, or when registering an agent definition with a gate.
---

# Delegated agents

`delegate_launch` runs a task in a child conversation. The child has its own
context and toolkit. Runs survive a Pi restart.

Delegate only when a separate context helps. Do the work directly when one tool
call answers the question.

## Before you launch

Delegate when:

- The task needs its own context, and only a summary must return.
- Two or more tasks are independent and can run at once.
- The task needs a narrower toolset than this session.
- The task should keep working after this turn. Launch it with
  `"execution": "detached"`.

Do not delegate:

- A question that one `read`, `grep`, `find` or `bash` call answers.
- A task that needs this conversation's history or decisions.

The prompt section lists the presets. Registered names come from the user. If a
name is unknown, the launch error lists the available names. Presets have no
gates. A registered definition may carry gates.

`scout` and `reviewer` have only `read`. They cannot list a directory or run a
command. Name the files to read. Use `builder` only when the child may change
files; it also has `write` and `edit`.

## Launch

```json
{
  "request": {
    "kind": "single",
    "agent": "scout",
    "task": "Read src/index.ts and list its exports."
  }
}
```

Three request kinds:

| Kind     | Use                                             |
| -------- | ----------------------------------------------- |
| `single` | One task in one child conversation              |
| `fanout` | Independent tasks in one lane, started together |
| `review` | Reviewers that each return a disposition        |

Full shapes, inline definitions and policies are in
[references/launch.md](references/launch.md).

Launch once per task. While a run is live, the same request reuses it. After it
settles, the same request starts a new attempt. Do not launch a duplicate to
make a live run finish.

## Handle the result

The launch returns text and names the status. A waiting, running, queued,
stopped, denied or failed result also names the run id. An answered single
result is the answer. An answered fanout or review result names the run id and
the group summary.

| Status     | Action                                                                   |
| ---------- | ------------------------------------------------------------------------ |
| `answered` | Use the answer. Relay it with its evidence.                              |
| `waiting`  | Ask the user about the gate, unless they asked you to decide. See Gates. |
| `running`  | Keep the run id. End the turn; the settle notice starts the next one.    |
| `queued`   | Keep the run id. End the turn; the settle notice starts the next one.    |
| `failed`   | Read the diagnostic. Resume or report. Do not retry blindly.             |
| `stopped`  | Resume when the work still matters.                                      |
| `denied`   | Report the denial. Do not retry the same call.                           |

A resume starts a new attempt. Pass a larger `maxTurns` to give a turn-limited
run more rounds without repeating its work. If it returns `stopped` again, read the
per-child cause with `delegate_status` or relaunch a narrower task. Do not
resume in a loop.

A launch waits up to 10 minutes, then returns `running` or `queued`. The run
keeps working after the tool call returns. A fanout result is a count. A review
result is the aggregate disposition. Call `delegate_status` to read child
answers and reviewer notes. A review task must contain the diff or the files to
read. Reviewers do not see this conversation.

A `waiting` group with no gate is a fanout whose children still run. Keep the
run id, end the turn, and let the settle notice wake you. There is nothing to
decide.

Do not wait inside your turn. Never run `sleep`, and never poll
`delegate_status` in a loop: the settle notice is the signal that the run is
done, and it starts a turn of its own.

## Detached runs

`"execution": "detached"` returns the run id at claim, with no wait and no
deadline. Use it when the turn should continue while the child works.

Two things can follow a detached launch:

- One status notice arrives when the run settles. It starts a turn, so it can
  continue your plan. It needs no decision; read the answer with
  `delegate_status`, then end the turn when nothing is scheduled.
- A gate or request alert starts a turn too. It needs a decision, so answer it.

A detached group waits up to 5 seconds for its children to start, so the answer
names one row per child. Read child answers from `delegate_status`, not from the
launch answer.

Full rules are in [references/launch.md](references/launch.md).

## Turn budget

One round is one tool round, not one message: a `read`, a `bash` call and an
`edit` each consume one. `maxTurns` bounds the rounds one child may take;
reaching it ends the run `failed (turn_limit)` after that round's tools ran, so
the edits and the tool results survive.

Size it; do not raise a global number: about one round per file edit, three to
six for a long reference document, five to ten for a verify-and-report cycle.
Pass `maxTurns` on the request for the whole call, or on one fanout child or
reviewer for one child. A child's value wins over the request's, which wins over
the definition's, which wins over `defaults.maxTurns` (120); every value is
clamped to `caps.maxTurns` (400), and a budget never goes below one round.

## Failures

A failed run carries `(reason): detail` in `delegate_status` and on its child
line. Durable retries the generation it can retry: the package logs one line per
retry, and `retryable: true` on a failure means durable already retried.

| Reason                                                                    | What to do                                                                                                                                                 |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model_error`                                                             | Read `retryable`. True: relaunch once, and do not fan out four at a time. False: read the detail and report it.                                            |
| `turn_limit`                                                              | Resume with a larger `maxTurns`; the work is kept and the run gets fresh rounds. If the run already sits at the ceiling, split the task into two children. |
| `no_model`                                                                | Fix the configuration (`fix_config`): the definition has no usable model.                                                                                  |
| `internal`                                                                | A package-side failure: read the detail, report it, and relaunch only if the task is still worth running.                                                  |
| `interrupted`, `faulted`, `orphaned`, `restart_limit`, `aborted`, `reset` | Relaunch once after reading the detail; these are transient or host-side.                                                                                  |
| `nothing_to_answer`                                                       | Narrow the task: give the child a concrete deliverable.                                                                                                    |

## Status and control

Call `delegate_status` with `{}` to list the newest 50 runs. Pass `run` or
`lane` to narrow the view. It prints one line per run, the gate names in the
line of a waiting run, child answers, lane counts and reviews. A run line ends
with `· detached` for a detached run and `· turns N` for its budget. A failed
run shows `failed (reason): detail`. A final line counts the older runs it left
out.

`delegate_control` supports `steer`, `stop`, `resume`, `approve` and `deny`.
Exact arguments, resume rules and error recovery are in
[references/control.md](references/control.md).

## Gates

A gate parks a tool call until a decision. Gates belong to the agent
definition. You cannot add or remove one at launch.

The mechanism has no human check: any session that can call `delegate_control`
can decide. The default policy is to ask the user. Do not decide on the user's
behalf unless the user asked for that policy.

1. Read the run id from the launch text, or from the run line in
   `delegate_status`. A waiting run names its gate on the same line.
2. Tell the user what the run wants to do and why it parked.
3. Ask for `approve` or `deny`. Do not decide for the user unless they asked
   you to.
4. Call `delegate_control` with the run id, gate name and an optional note.
5. If it returns `GateAlreadyDecided`, call `delegate_status` and report the
   run status. Do not send the same decision again.

One gate can hold several children of a fanout. One decision releases all of
them. Use the run id on the run line, not a child run id. An approval unlocks
every later call that matches the same rule in that run; it is not a per-call
decision.

`match` gates `bash` only. A rule with `match` on `read` never parks. To gate
`read`, omit `match`, which parks every read in that child. Rule fields, scope
and automation routes are in [references/gates.md](references/gates.md).

## Definitions

A registered definition owns the tools, extensions and gate rules of the
child. The declarative fields, presets and task-shaping rules are in
[references/definitions.md](references/definitions.md). If the user asks to add
a gated agent, follow that reference. The package README has the published
package recipe.

A definition may select MCP tools by pattern. A pattern must name its server:
`mcp__<server>__*`. `mcp__*` is refused, and an unknown namespace fails the
launch. Only servers that a registered definition references connect, so an
inline definition can use those tools but cannot bring in a server on its own.

## Limits

- The Pi process that owns the session is the only writer. Do not open or copy
  the SQLite store.
- Lanes and the session have run caps. A large fanout starts in waves and can
  take longer than one wait.
- Runs and gates survive a restart. Read status before you relaunch work.
