# Control reference

## Contents

- Actions
- Status
- Resume
- Gate decisions
- Errors
- Restart

## Actions

`delegate_control` takes one action.

| Action    | Arguments                      |
| --------- | ------------------------------ |
| `steer`   | `run`, `message`               |
| `stop`    | `run`                          |
| `resume`  | `run`                          |
| `approve` | `run`, `gate`, optional `note` |
| `deny`    | `run`, `gate`, optional `note` |

```json
{ "action": "steer", "run": "<run id>", "message": "Also check the lockfile." }
```

- `steer` sends input to a run that is `running` or `waiting`.
- `stop` aborts the run and waits for it to settle.
- `approve` and `deny` decide one gate. The call waits up to the launch wait
  for the run to settle, then returns the current view. The run can still be
  running when the call returns.

## Status

`delegate_status` prints text. It shows:

- one line per run: run id, definition and status, with the diagnostic when the
  run failed.
- `waiting on gate <name>` in the run line when the run waits on a gate.
- a `missing:` line when the definition's tools or extensions cannot resolve.
- one line per child for a fanout or review.
- lane counts.
- one section per review, with each reviewer's disposition and note.
- a final count of older runs left out when the session has more than 50 runs.

Status values:

- `queued`: the task exists but no slot or child is active yet.
- `running`: the child works.
- `waiting`: the run waits. `waiting on gate` in the run line means a person
  must decide. No gate name means it waits for children.
- `answered`: the run has a result. The status line carries a single run's
  answer. Child answers appear on the child lines.
- `failed`: the diagnostic follows the status.
- `stopped`: a person or the fanout run aborted it.
- `denied`: the last gate was denied and the child did not answer.

Child run ids appear in the child lines. `steer` and `stop` accept a child run
id. `resume`, `approve` and `deny` use the top-level run id. A fanout or review
parent has no conversation, so `steer` on it fails; steer a child instead.

## Resume

Only a `failed` or `stopped` run can resume. A resume keeps the run id and
starts a new attempt that continues the same child conversation.

- A fanout resume keeps children that already answered and starts the others
  again.
- A resume fails when the definition's tools or extensions cannot resolve now.
  The message lists the missing names and the available ones. Report it. The
  definition owner must fix the registration.
- Do not resume an `answered` run. It already has a result.
- Do not resume a `running` run. Poll it.

## Gate decisions

1. Read the run id from the run line, and the gate name from its
   `waiting on gate` text.
2. Send `approve` or `deny` with the user's choice. Put their reason in `note`.
3. On success, the control result shows the new run status. If the run is still
   `running`, poll again later.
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

| Message starts with                                       | Meaning                                                   | Action                                       |
| --------------------------------------------------------- | --------------------------------------------------------- | -------------------------------------------- |
| `Definition "..." not found`                              | The agent name is unknown                                 | Use a listed name or an inline definition    |
| `Unresolved toolkit names:`                               | A tool or extension is not loaded                         | Report it; the owner must fix the definition |
| `Run ... not found`                                       | The run id is unknown, or status was asked for a child id | Use the run line's id for status             |
| `Run ... is ..., not running; nothing to steer`           | The run is not live                                       | Read its status                              |
| `Run ... has no child conversation to steer`              | A fanout or review parent cannot be steered               | Steer a child run instead                    |
| `Run ... is ...; only a failed or stopped run can resume` | The run is not resumable                                  | Read its status                              |
| `Run ... is missing ...; extensions: ...; tools: ...`     | The definition cannot resolve now                         | Report the missing and available names       |
| `Gate ... of run ... not found`                           | The run id and gate name do not match                     | List the pending gates                       |
| `Gate ... is already ...` or `Gate ... expired ...`       | Another decision won, or the gate expired                 | Read status; do not repeat the decision      |
| `An inline definition cannot set "..."`                   | The inline definition used an owner-only field            | Remove `extensions` or `approval`            |
| `Inline definition "..." adds tools ...`                  | The inline tools exceed the registered set                | Narrow `tools` to the registered set         |

## Restart

Runs, gates, decisions and answers are durable. After a Pi restart:

1. Call `delegate_status` with `{}`.
2. For a `waiting` run, show its gate to the user.
3. For a `running` run, poll until it settles.
4. Resume a `failed` or `stopped` run only when the work still matters.
5. Do not relaunch an `answered` run. Status shows a single answer, and child
   answers or review notes for a group.

A hard exit can leave a run `failed` with an orphaned reason. Resume it instead
of launching the task again.
