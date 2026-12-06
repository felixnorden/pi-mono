---
"@ftrdotdev/pi-delegates": minor
---

A settle notice starts a turn. The orchestration agents observed on 0.2.x held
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
