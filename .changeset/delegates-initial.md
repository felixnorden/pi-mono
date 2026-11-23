---
"pi-delegates": minor
---

Add `pi-delegates`, a durable agent-delegation extension on `@earendil-works/pi-durable` 1.6.0.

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
