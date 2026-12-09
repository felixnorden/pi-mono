---
"@ftrdotdev/pi-delegates": patch
---

Give the durable ports one Effect service each, so the domain reads the harness
through a service and every commit crosses the bridge in one place. No public API
change: the tool results, refusal text, log lines, golden listings and commit
contents are unchanged, and the extension's entry points keep their promise
shapes.

`DurableHarness` owns the read side of the port and the borrowed committer,
`CommitService` runs a callback's Effect inside one released commit with a
`TxService` for that call, and `ModelsService` owns the host facade's three
reads. `SessionAccess` carries the live handle to a tool that was built before
any session existed. The package's `async-function` override block is gone: each
surviving promise sits behind one header naming the released interface it wraps
(`ToolRegistration`, `TaskDefinition`, `PromptSection`, `McpClientFactory`).
