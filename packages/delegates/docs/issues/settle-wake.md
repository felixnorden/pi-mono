# A settle notice cannot start a turn, so an orchestrator sleeps instead of finishing its turn

Status: fixed by this branch, kept for the evidence. One schema version and one
host option.

## Summary

`execution: "detached"` returned a run id at claim in 0.2.0, and one settle
notice reports the run afterwards. The notice cannot start a turn:

- `notifySettled` sends `{ deliverAs: "followUp", triggerTurn: false }` —
  `src/extension/inspector-command.ts:214-224`.
- A gate alert and a request alert send the same shape with
  `triggerTurn: true` — `src/extension/inspector-command.ts:203,253`.
- The host stores a message that arrives while idle and starts no turn
  (`@earendil-works/pi-coding-agent` `docs/extensions.md:1648`), and appends a
  `followUp` with `triggerTurn: false` only after the current turn ends
  (`docs/extensions.md:1649`).

An orchestrator therefore has two options after a detached launch: end the turn
and never be woken, or hold the turn open and poll. It polls.

The skill said to poll:

- `skills/pi-delegates/SKILL.md:75-76` — `running` and `queued` both end with
  "poll `delegate_status`".
- `skills/pi-delegates/SKILL.md:102-104` — "It starts no turn. It needs no
  reply. Call `delegate_status` when you need the answer."
- `references/launch.md:176,187`, `references/control.md:93,123,165`,
  `references/gates.md:127` — every unfinished outcome says poll.
- The `delegate_launch` guideline repeats it —
  `src/extension/tools.ts:379`.

Nothing forbade `bash sleep`. "Poll until it settles" is one loop:
`sleep 30 && delegate_status`. The observed pattern was the documented one.

## Evidence

Orchestrator sessions that launched three to six detached builders:

- Each launch was followed by a `bash` call of the form
  `sleep 20; true` or `sleep 30`, then one `delegate_status` call, repeated
  until the run settled. The runs were launched one at a time, so the wall
  clock was the sum of the children plus the poll intervals.
- `delegates.log` held the matching `run.settled` lines, each written after the
  parent had already read the answer from `delegate_status`. The notice never
  reached the turn that was waiting: a `followUp` with `triggerTurn: false`
  waits for the turn to end.
- Gate and request alerts in the same sessions did start a turn. The signal an
  orchestrator waits for was the only one that could not.

The second gap: a launch whose `wait` hit the 10-minute deadline returned
`Run <id> is running.` (`src/domain/orchestration/launch.ts:294-316,279-282`)
and the run stayed `wait` (`src/domain/run-records.ts:103,132`). The settle
watcher admits only `execution === "detached"`
(`src/extension/settle-alerts.ts:73`), so that run produced no notice at all,
and `delegate_control` that returned before the run finished did the same. The
skill told the agent to poll a run that would never notify.

## Proposal

1. **Wake on settle.** `notifySettled` sends `triggerTurn: true`. The settle
   message joins gates and requests as a signal that may start a turn, and the
   message text says what to do: continue the plan, end the turn when nothing is
   scheduled.
2. **Mark the runs a caller still holds.** Add `noticePending` to the run
   document, set at claim for a detached run and after the wait when a launch or
   a control returns a non-terminal view. The settle watcher admits on that
   marker instead of `execution === "detached"`, so a timed-out `wait` launch
   and a timed-out control action notify too.
3. **Teach the end-of-turn rule.** Replace every "poll" sentence with "end your
   turn; the settle notice starts the next one", and keep `delegate_status` as
   the on-demand read. A fanout that the agent must wait on is a blocking wait
   on purpose; work that should continue after the turn is detached.

A `delegate_wait` tool was the alternative. It removes the sleep, but it holds
the turn open, which is the behavior this note removes. It stays deferred until
an agent needs "wait here now" with no other work to do.

## Open questions

1. Does one wake per settle window cost a turn per child? The window is one
   second and the rows coalesce (`SETTLE_COALESCE_MS`), so a fanout of four
   usually wakes once. A child that settles a minute later wakes once more.
2. Should a wake arrive while the session is idle but the user is composing? The
   host starts the turn immediately. Coalescing bounds the number of wakes; a
   per-session "quiet" setting is deferred until someone asks for it.
3. Does a workflow script need a park on run settlement? Durable already parks a
   script gate on a signal (`src/domain/orchestration/workflow.ts:753`). A
   `wait` script tool that parks on the same kind of signal is deferred with
   `delegate_wait`.
