# Control reference

## Contents

- Actions
- Status
- Resume
- Questions
- Gate decisions
- Errors
- Restart

## Actions

`delegate_control` takes one action.

| Action    | Arguments                      |
| --------- | ------------------------------ |
| `steer`   | `run`, `message`               |
| `stop`    | `run`                          |
| `resume`  | `run`, optional `maxTurns`     |
| `approve` | `run`, `gate`, optional `note` |
| `deny`    | `run`, `gate`, optional `note` |
| `answer`  | `run`, `request`, `answer`     |
| `decline` | `run`, `request`               |

```json
{ "action": "steer", "run": "<run id>", "message": "Also check the lockfile." }
```

- `steer` sends input to a run that is `running` or `waiting`.
- `stop` aborts the run and waits for it to settle.
- `approve` and `deny` decide one gate. The call waits up to the launch wait
  for the run to settle, then returns the current view. The run can still be
  running when the call returns.
- `answer` answers a delegate's question and then waits like a launch: the run
  settles, or it asks its next question. `decline` cancels the question and
  returns at once.

## Status

`delegate_status` prints text. It shows:

- one line per run: run id, definition and status, with the diagnostic when the
  run failed.
- `waiting on gate <name>` in the run line when the run waits on a gate.
- `waiting on request <id>` in the run line when the run waits on a question.
- a `missing:` line when the definition's tools or extensions cannot resolve.
- one line per child for a fanout or review.
- lane counts.
- one section per review, with each reviewer's disposition and note.
- a final count of older runs left out when the session has more than 50 runs.

Status values:

- `queued`: the task exists but no slot or child is active yet.
- `running`: the child works.
- `waiting`: the run waits. `waiting on gate` in the run line means a person
  must decide, and `waiting on request` means a person must answer. No gate or
  request name means it waits for children.
- `answered`: the run has a result. The status line carries a single run's
  answer. Child answers appear on the child lines.
- `failed`: the diagnostic follows the status.
- `stopped`: a person or the fanout run aborted it.
- `denied`: the last gate was denied and the child did not answer.

Child run ids appear in the child lines. `steer`, `stop` and `answer` accept a
child run id. `resume`, `approve` and `deny` use the top-level run id. A fanout
or review parent has no conversation, so `steer` on it fails; steer a child
instead.

## Resume

Only a `failed` or `stopped` run can resume. A resume keeps the run id and
starts a new attempt that continues the same child conversation.

- A fanout resume keeps children that already answered and starts the others
  again.
- A resume fails when the definition's tools or extensions cannot resolve now.
  The message lists the missing names and the available ones. Report it. The
  definition owner must fix the registration.
- A resume may carry a larger `maxTurns` than the run recorded. The value applies
  to the same child conversation, so finished work is kept and the run gets fresh
  rounds. It is raise-only: a value at or below the recorded budget is refused,
  and the message names that budget. A resume with no `maxTurns` resumes exactly
  as before. A value above the configured ceiling is clamped to it, so a value
  above the ceiling on a run already at it is refused: no larger value exists,
  and the remedy is to split the task.
- A fanout or review resume cannot carry `maxTurns`: a group records a budget per
  child, so one number cannot say which child it applies to. Such a resume is
  refused before any write. Per-child resume budgets are not supported yet.
- Do not resume an `answered` run. It already has a result.
- Do not resume a `running` run. Keep its id; the settle notice starts the next
  turn.

## Questions

A definition that lists `questions` in `extensions` and `ask` in `tools` can put
one question to the user. The launch returns `waiting` with the request id
instead of blocking, and the parent message carries the exact `questions`
parameter.

1. Ask the user with the `question` tool when it exists, otherwise in plain
   text. Never answer for them.
2. Send `{ "action": "answer", "run": "<run id>", "request": "<request id>", "answer": "<label or text>" }`
   with their answer. The answer is trimmed; an option number or the label in
   any case stores the label as written.
3. When the user cancels the dialog, send
   `{ "action": "decline", "run": "<run id>", "request": "<request id>" }`.
   The child gets an error naming the reason.
4. The user can answer without you with `/delegates:answer`; with no argument it
   opens a picker.

A question expires 24 hours after it opens. A second answer and an answer
outside the options are refused. A decided request is pruned seven days after
it was requested.

## Gate decisions

1. Read the run id from the run line, and the gate name from its
   `waiting on gate` text.
2. Send `approve` or `deny` with the user's choice. Put their reason in `note`.
3. On success, the control result shows the new run status. If the run is still
   `running`, end the turn; the settle notice starts the next one.
4. On `GateAlreadyDecided`, the gate expired or another decision won. Read
   `delegate_status` and report the run status. Do not send the same decision
   again.
5. On `GateNotFound`, the run id or gate name is wrong. List the gates again.

A gate expires 24 hours after it opens. The parked call then fails instead of
running.

Only decide a gate when the user asked for that decision. Never approve on the
user's behalf unless the user asked you to decide.

## Errors

These arrive as the tool text, not as an exception.

| Message starts with                                             | Meaning                                                   | Action                                       |
| --------------------------------------------------------------- | --------------------------------------------------------- | -------------------------------------------- |
| `Definition "..." not found`                                    | The agent name is unknown                                 | Use a listed name or an inline definition    |
| `Unresolved toolkit names:`                                     | A tool or extension is not loaded                         | Report it; the owner must fix the definition |
| `Run ... not found`                                             | The run id is unknown, or status was asked for a child id | Use the run line's id for status             |
| `Run ... is ..., not running; nothing to steer`                 | The run is not live                                       | Read its status                              |
| `Run ... has no child conversation to steer`                    | A fanout or review parent cannot be steered               | Steer a child run instead                    |
| `Run ... is ...; only a failed or stopped run can resume`       | The run is not resumable                                  | Read its status                              |
| `Run ... ran with maxTurns ...; resume needs a larger maxTurns` | The requested budget does not raise the recorded one      | Pass a larger value                          |
| `Run ... is at the ceiling (...); resume cannot add rounds`     | The run already sits at the configured ceiling            | Split the task; no larger value exists       |
| `Run ... is missing ...; extensions: ...; tools: ...`           | The definition cannot resolve now                         | Report the missing and available names       |
| `Gate ... of run ... not found`                                 | The run id and gate name do not match                     | List the pending gates                       |
| `Request ... not found`                                         | The run id and request id do not match                    | List the pending requests                    |
| `Request ... is already answered`                               | Another answer won                                        | Read status; do not answer again             |
| `Request ... is cancelled: declined` or `... expired ...`       | The user declined, or the deadline passed                 | Report it; do not answer again               |
| `An answer must be one of: ...`                                 | The text matches no label and free text is off            | Ask again, or use one of the labels          |
| `Gate ... is already ...` or `Gate ... expired ...`             | Another decision won, or the gate expired                 | Read status; do not repeat the decision      |
| `An inline definition cannot set "..."`                         | The inline definition used an owner-only field            | Remove `extensions` or `approval`            |
| `Inline definition "..." adds tools ...`                        | The inline tools exceed the registered set                | Narrow `tools` to the registered set         |

## Restart

Runs, gates, decisions, questions and answers are durable. After a Pi restart:

1. Call `delegate_status` with `{}`.
2. For a `waiting` run, show its gate or its question to the user.
3. For a `running` run, keep its id and end the turn; the settle notice starts
   the next one.
4. Resume a `failed` or `stopped` run only when the work still matters.
5. Do not relaunch an `answered` run. Status shows a single answer, and child
   answers or review notes for a group.

A hard exit can leave a run `failed` with an orphaned reason. Resume it instead
of launching the task again.
