# Definition reference

## Contents

- Two shapes
- Registered definition fields
- Presets
- Register a definition
- Inline definition
- Task shaping
- Where names resolve

## Two shapes

A definition describes a child conversation: its prompt, tools, extensions,
model, working directory and approval rules.

- A **registered definition** is created in a Pi extension and passed to
  `createDelegatesExtension({ definitions: [...] })`. It owns `extensions` and
  `approval`.
- An **inline definition** is sent inside a `single` launch. It narrows a
  registered definition or defines a one-off agent. It owns neither
  `extensions` nor `approval`.

## Registered definition fields

```ts
import { defineAgent } from "@ftrdotdev/pi-delegates/agents";

const deployer = defineAgent({
  name: "deployer",
  role: "Deploy agent",
  prompt: { role: "You deploy the service and report the result." },
  tools: ["read", "bash"],
  extensions: ["coding-tools"],
  approval: {
    gates: [{ name: "deploy", tools: ["bash"], match: "deploy" }],
  },
});
```

| Field            | Required | Meaning                                                                                                                                                     |
| ---------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`           | yes      | The name `delegate_launch` uses. A registered name overrides the preset of the same name.                                                                   |
| `role`           | yes      | Short label in status and the prompt section.                                                                                                               |
| `prompt.role`    | yes      | The child's role instructions.                                                                                                                              |
| `prompt.shared`  | no       | Text rendered before `prompt.role`.                                                                                                                         |
| `tools`          | yes      | Tool names the child may call. Each name must resolve at launch.                                                                                            |
| `extensions`     | yes      | Installed durable extension names. `coding-tools` is the built-in coding extension. `gate-guard` is added automatically when `approval.gates` is non-empty. |
| `approval.gates` | yes      | Gate rules committed with the run's toolkit. Use `{ "gates": [] }` for no gate. See [gates.md](gates.md).                                                   |
| `model`          | no       | `{ "provider": "...", "modelId": "..." }`. Omitted: the host session's model at launch.                                                                     |
| `thinkingLevel`  | no       | `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. Omitted: the host session's level at launch.                                                   |
| `cwd`            | no       | The child's working directory. Omitted: the host session's working directory at launch.                                                                     |

`defineAgent` only types the object. It does not validate names. The launch
resolves every tool and extension name and fails before a run exists when one
is missing.

## Presets

| Preset     | Role                 | Tools                           |
| ---------- | -------------------- | ------------------------------- |
| `scout`    | Read-only explorer   | `read`                          |
| `builder`  | Implementation agent | `read`, `bash`, `write`, `edit` |
| `reviewer` | Review agent         | `read`                          |

Presets use the host session's model and thinking level at launch. They carry
no approval rules.

The prompt section lists the presets. `/delegates` lists the presets and every
registered definition. A registered definition that does not reuse a preset
name is not added to the prompt section, so an agent knows it only when the
user names it or the launch error lists it.

## Register a definition

### From a checkout

Load a single definition file. The file imports the package, exports the
extension factory, and Pi loads no other copy:

```bash
pi -ne -e <checkout>/packages/delegates/examples/gated.ts
```

See [examples/README.md](../../../examples/README.md) for the scratch repository
and the fanout request.

### From a published package

Create a local package that depends on `@ftrdotdev/pi-delegates` and re-exports
the factory. Follow "Register an agent with a gate" in the package README. Do
not also load the package or the checkout: two copies register the tools twice.

## Inline definition

Add `definition` to a `single` request:

```json
{
  "request": {
    "kind": "single",
    "agent": "scout",
    "task": "List the exports in src/index.ts.",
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

Rules:

- `extensions` and `approval` are rejected with the field name.
- When the name is registered, `tools` must be a subset of the registered
  tools. The launch names every extra tool and writes no run.
- When the name is registered, the registered prompt, role, extensions and
  approval win. The inline definition can narrow `tools` and fill a field the
  registered definition leaves empty.
- When the name is not registered, the one-off agent gets `coding-tools` and no
  gates.
- An omitted `model` or `thinkingLevel` falls back to the registered value,
  then to the host session's value at launch.

## Task shaping

- `scout` and `reviewer` have only `read`. They cannot list a directory, run a
  command or write a file. Name the files to read. Use `builder` only when the
  child may change files; it also has `write` and `edit`.
- Ask for one bounded answer. An open-ended "explore and summarize each
  directory" can exhaust the turn limit and end `stopped`. A narrow request
  such as "read package.json and quote the test script" answers.
- Reviewers see only `task` and their role prompt. Paste the diff or name the
  files they must read.
- A fanout task is one child's whole instruction. It does not see this
  conversation.
- A resumed `stopped` run starts a new attempt. If it returns `stopped` again,
  read the per-child cause with `delegate_status` or relaunch a narrower task.
  Do not resume in a loop.

## Where names resolve

The runtime registry holds the installed durable extensions and tools. The
launch resolves `tools` and `extensions` against it before it writes a run. A
missing name returns:

```text
Unresolved toolkit names: <names>. Available extensions: <names>. Available tools: <names>.
```

Report the message. The definition owner must fix the registration.

A definition may select MCP tools by pattern. A pattern must name its server:
`mcp__<server>__*` or `mcp__<server>__<prefix>*`. `mcp__*`, a partial namespace
and a `*` outside `mcp__` are refused. An unknown namespace fails the launch and
lists the available namespaces and the configured servers that are not
connected. Only servers that a registered definition references connect, so an
inline definition cannot bring in a server on its own. The package README has
the `mcp.json` rules.
