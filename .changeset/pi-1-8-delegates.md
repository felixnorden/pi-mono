---
"@ftrdotdev/pi-delegates": minor
---

Require Pi 1.8.0. The package now pins `pi-durable` 1.8.0, whose `pi-ai` pin the
load check compares with the host.

Report a delegate's model usage to the parent session with `pi.appendUsage()`,
once per terminal task, so the footer and `/session` include subagent cost.
The report reads Durable's per-conversation usage ledger, so compacted turns
still count, and a resumed task reports only the usage added since the previous
task. Runs written by an older package report once at the next start. The run
document moves to schema version 6 and records the task and totals each report
covers.

Honor `"protocol": "2026-07-28"` from `mcp.json` when the package builds its own
MCP client.

Dependency bump: `@earendil-works/chord`, `pi-ai`, `pi-coding-agent`,
`pi-codemode`, `pi-durable`, `pi-mcp`, `pi-schema` and `pi-tui` to 1.8.0. A run's
parked call now returns the tagged `{ kind: "sleep", ... }` shape.
