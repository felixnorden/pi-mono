# Launch reference

## Contents

- Request wrapper
- Single
- Inline definition
- Fanout
- Review
- Detached execution
- Waiting and deadlines
- Mistakes to avoid

## Request wrapper

Every call has one top-level `request` object. The `kind` field goes inside
`request`.

```json
{
  "request": {
    "kind": "single",
    "agent": "scout",
    "task": "Read package.json and quote the test script."
  }
}
```

## Single

Fields are `agent`, `task` and optional `definition`.

- `agent` is a preset or a registered name.
- `task` is the child's whole instruction. The child sees this text and its
  definition prompt, not this conversation.
- A single run uses lane `default`.

Use `single` for one bounded task. Use several singles when each task needs its
own run record and answer.

## Inline definition

Add `definition` to a single request to narrow a registered agent or to define a
one-off agent.

```json
{
  "request": {
    "kind": "single",
    "agent": "scout",
    "task": "Read src/index.ts and list the exported functions.",
    "definition": {
      "name": "scout",
      "role": "Scout",
      "prompt": { "role": "You inspect code and report names." },
      "tools": ["read"],
      "thinkingLevel": "low"
    }
  }
}
```

Fields are `name`, `role`, `prompt.shared` (optional), `prompt.role`, `tools`,
optional `model` (`{ "provider": "...", "modelId": "..." }`), optional
`thinkingLevel`, optional `cwd`.

Rules:

- `extensions` and `approval` belong to a registered definition. Sending either
  is rejected with the field name.
- Inline tools must be a subset of the registered agent's tools when the name
  is registered. Otherwise the launch fails and names the extra tools.
- With no registered agent of that name, the inline agent gets the coding
  toolkit and no gates.
- An omitted model or thinking level falls back to the registered agent's value,
  then to the host session's value at launch.

## Fanout

Fields are `lane`, `agents` and optional `policy`.

```json
{
  "request": {
    "kind": "fanout",
    "lane": "audit",
    "agents": [
      { "agent": "scout", "task": "Read src/index.ts and list the exports." },
      { "agent": "scout", "task": "Read package.json and quote the build script." }
    ],
    "policy": "allSettled"
  }
}
```

- `lane` is required. Every child runs in it.
- `agents` keeps its order. Child index and status order match.
- `policy` is `allSettled` (default) or `failFast`. `failFast` aborts the other
  children after one fails. Under `allSettled`, every child finishes.
- Caps apply. Children start in waves when a lane or the session is full.
- The fanout answer is a count, such as `3 children answered`. The result names
  the run id. Call `delegate_status` with that id and read the child lines.
- One failed child fails the fanout run and names the child index and agent.
  Children that had already answered keep their answers; the rest stop.
- A gate on any child belongs to the fanout run id. One decision releases every
  child parked on that gate.

## Review

Fields are `task`, `reviewers` and optional `lane` (default `review`).

```json
{
  "request": {
    "kind": "review",
    "task": "Review src/auth.ts for correctness. Read it and src/auth.test.ts.",
    "reviewers": [{ "agent": "reviewer" }, { "agent": "reviewer" }]
  }
}
```

Each reviewer gets the task plus an instruction to end with:

```json
{ "disposition": "accepted" | "changes_requested" | "rejected" | "inconclusive", "note": "..." }
```

The review answer is the aggregate, in this order: `rejected` if any reviewer
rejects, then `changes_requested`, then `inconclusive`, otherwise `accepted`.
A missing or invalid disposition counts as `inconclusive`.

The aggregate alone does not say what to change. Call `delegate_status` with
`{}` and read `reviews` for each reviewer's disposition and note.

The review does not capture a diff. Reviewers see only `task` and their role
prompt. Paste the diff into `task`, or name the files they must read.

## Detached execution

`"execution": "detached"` returns the run id and the opening status at once,
with no wait and no deadline. `delegate_status` and one status notice report the
run afterwards. The notice starts a turn, so it can continue the plan, and it
needs no answer: read the run with `delegate_status` and end the turn when
nothing is scheduled.
`"execution": "wait"` and an absent field are the same request and the same run.
Single, fanout and review requests all accept the field.

A workflow script's `launch` and `launch_many` take the same field. They answer
the run id, the opening status and an empty answer, so a script can start a
child and keep working. `launch_many` answers one entry per child. A scripted
detached launch reports the status at claim, which is `queued`; reading the child
would race its own start. A detached group also waits until its children are
claimed (at most 5 seconds), so the answer names one entry per child.

```json
{
  "request": {
    "kind": "single",
    "agent": "builder",
    "task": "Run the full test suite and report the failures.",
    "execution": "detached"
  }
}
```

A settle notice starts a turn too, for a detached run or a run whose launch or
control returned before it finished.

A gate or request alert still starts a turn, for a detached run too: it needs a
decision, so it cannot wait for you to type.

## Waiting and deadlines

A launch returns as soon as one of these happens:

- The child or group settles. The result is `answered`, `failed`, `stopped` or
  `denied`.
- A gate becomes pending. The result is `waiting` with `gates`.
- The wait deadline passes. The result is `running` or `queued` with the run id.

The default deadline is 10 minutes. A running or queued run is not lost: its
settle notice arrives when it ends. End the turn, call `delegate_status` when you
need the state before then, and never run `sleep` or a poll loop.

A failed run answers `Run <id> failed: <reason>.`. A single run that hit
`turn_limit` also names the budget it ran with and adds
`Resume it with delegate_control and a larger maxTurns, or split the task.`

## Mistakes to avoid

- `kind` at the top level instead of inside `request`.
- A fanout without `lane`.
- Launching the same task twice after a timeout. Keep the first run id; its
  settle notice arrives.
- Reading only the fanout count or review aggregate. Call `delegate_status` to
  read child answers and reviewer notes.
- Sending `extensions` or `approval` in an inline definition.
