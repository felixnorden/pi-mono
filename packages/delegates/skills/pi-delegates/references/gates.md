# Gate reference

## Contents

- What a gate is
- Rule fields
- What parks
- Scope and stickiness
- Decide a gate
- Who can decide
- Automation
- Expiry and errors

## What a gate is

A gate is a durable suspend point. When a tool call matches a rule, the call
stops before the tool runs. The run stays open. A `delegate_control` approve or
deny decides the gate, and the parked call resumes, runs or fails.

A gate belongs to a registered definition. An inline definition cannot add,
remove or change one. Presets carry no gates.

## Rule fields

```ts
approval: {
  gates: [{ name: "deploy", tools: ["bash"], match: "deploy" }],
}
```

| Field   | Required | Meaning                                                                        |
| ------- | -------- | ------------------------------------------------------------------------------ |
| `name`  | yes      | The gate name. One decision covers this name in every child of the run.        |
| `tools` | yes      | Tool names the rule watches. A name outside the list never parks.              |
| `match` | no       | Case-sensitive substring of the raw `bash` command. It applies to `bash` only. |

`gate-guard` is added to the child's extensions when `approval.gates` is
non-empty. The child's `bash` and other coding tools are wrapped so the check
runs before the real tool.

## What parks

For each call, the wrapper finds the first rule whose `tools` contains the tool
name, then:

- If `match` is absent, the call parks.
- If `match` is present and the tool is `bash`, the call parks when the raw
  `command` argument contains the substring.
- If `match` is present and the tool is not `bash`, the call does not park.

Two consequences matter:

- A rule with `match` on `read` never fires. The read runs and returns its
  content. The gate does not warn. Put `match` on `bash`, or omit `match` to
  gate every read.
- `tools: ["read"]` with no `match` parks every read in that child, including
  reads the child needs for context.

The match is a plain substring check, not a shell parse. `cat vault.txt` and
`cat ./sec/vault` both match `vault`. `cat VAULT.txt` and `cat ./sec/v` do not.
The rule does not know whether the command is safe.

## Scope and stickiness

A gate is keyed by `(run id, gate name)`.

- The run id is the launch run. For a fanout or review, every child uses the
  parent run id.
- The gate name is the rule's `name`. Two definitions with the same gate name
  in one run share one gate and one decision.
- Every parked task and child is appended to the gate record. One decision
  releases every task parked on that name.

A decision is permanent for the run:

- `approved`: every later call that matches the same rule in that run runs
  without parking. The gate is a one-time unlock, not a per-call approval.
- `denied` or `expired`: every later call that matches the same rule returns
  the blocked result and does not run.

A different rule with a different gate name keeps its own decision.

There is no per-call approval and no revocation. To change the rules, start a
new run with a different definition.

## Decide a gate

Use `delegate_control`:

```json
{ "action": "approve", "run": "<run id>", "gate": "deploy", "note": "checked the plan" }
```

```json
{ "action": "deny", "run": "<run id>", "gate": "deploy", "note": "wrong service" }
```

The call writes one decision, then waits for the run to settle up to the launch
wait. The run can still be `running` when the call returns. It records
`decidedBy.sessionId`, the deciding session.

`approve` and `deny` use the top-level run id. A child run id is not the gate
handle.

The first decision wins. A second decision returns `GateAlreadyDecided` and
names the current status. A decision after the deadline returns the same error
with `expired`. Read `delegate_status` and report it. Do not send the decision
again.

## Who can decide

The mechanism has no notion of a person. Any session that can call
`delegate_control` approve or deny can decide a gate. `decideGate` is the
writer behind that tool; it is not exported from `index.ts`.

The shipped skill tells the agent to ask the user before it decides. That is a
policy, not an enforcement. An orchestrator can apply a different policy.

A child cannot decide its own gate. A child toolkit holds only its definition's
tools, never `delegate_control`.

## Automation

Three routes exist today.

1. **An orchestrator session or codemode block.** A session calls
   `delegate_launch`, reads the run with `delegate_status` when the settle notice
   arrives, applies a rule, then calls `delegate_control`. A codemode block has
   no turn to be woken in: it launches without `"execution": "detached"` so the
   call waits for the run, up to the launch wait, or it starts a detached child
   and reads `delegate_status` before it returns. Nothing in the mechanism
   requires a human.
2. **An extension tool around `decideGate`.** An embedder can map evidence to
   approve or deny. This imports an internal module path, so it is not a
   supported API.
3. **No gate.** A definition without rules never parks. This is the automation
   baseline.

What does not exist:

- No auto-approve rule, predicate or policy engine at park time.
- No per-call approval. Scope is `(run, gate)`.
- No external decider. The Pi process that owns the session is the only
  writer.
- No self-approval by the child.

Example codemode recipe:

```js
const launch = await tools.delegate_launch({
  request: { kind: "single", agent: "deployer", task: "deploy the service" },
});
const run = /run:\S+?#\d+/.exec(launch)?.[0];
const status = await tools.delegate_status({ run });
if (status.includes("waiting on gate deploy")) {
  await tools.delegate_control({ action: "approve", run, gate: "deploy", note: "allowlist hit" });
}
```

The block must hold the run id and decide from evidence it can see. It cannot
inspect the parked command: `delegate_status` prints the gate name and the
child state, not the command.

## Expiry and errors

A gate expires 24 hours after it opens. The parked call then returns
`Gate <name> expired; <tool> did not run.` as an error result. A late decision
returns `GateAlreadyDecided` with `expired before a decision`.

| Message                                              | Meaning                                                |
| ---------------------------------------------------- | ------------------------------------------------------ |
| `Gate <name> was denied; <tool> did not run.`        | The decision was deny. The tool did not run.           |
| `Gate <name> expired; <tool> did not run.`           | The deadline passed. The tool did not run.             |
| `Gate <name> is already <status>`                    | Another decision won. Read status; do not repeat.      |
| `Gate <name> of run <id> expired before a decision.` | The deadline passed before a decision. Do not repeat.  |
| `Gate <name> of run <id> not found`                  | The run id and gate name do not match. List the gates. |

`delegate_status` shows a waiting run as `waiting on gate <name>` and its
parked child as `waiting`.
