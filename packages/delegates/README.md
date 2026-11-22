# pi-delegates

pi-delegates is a Pi extension for durable agent delegation. A delegated agent
is a child conversation. Its toolkit (model, thinking level, tools, extensions,
instructions, working directory and approval rules) is committed when the run
starts. Close Pi, reopen the session, and the runs, conversations, checkpoints,
gate decisions and dispositions are still there.

## Requirements

- Pi `1.6.0`, declared as a peer dependency.
- Node `22.19.0` or newer. The store uses `node:sqlite`.
- `@earendil-works/pi-durable` `1.6.0` is installed with the package.

On load, the package checks that Pi resolved the same `@earendil-works/pi-ai`
version that pi-durable pins. When the versions differ, it refuses to load and
prints both versions.

Remove `pi-subagents` before you install this package. Both extensions provide
delegation tools, so pi-delegates refuses the session at startup while
`pi-subagents` is installed:

```bash
pi remove npm:pi-subagents
pi install npm:pi-delegates
```

## Agent skill

The package ships a skill for agents. It covers when to delegate, launch
shapes, run status, control and gates. Pi loads it when a task matches, or run
`/skill:pi-delegates`.

## Tools

| Tool               | Purpose                                                                  |
| ------------------ | ------------------------------------------------------------------------ |
| `delegate_launch`  | Start a single agent, a fanout in a lane, or a panel of reviewers        |
| `delegate_control` | `steer`, `stop`, `resume`, `approve` or `deny` a run                     |
| `delegate_status`  | Show runs, lanes and pending gates; with no argument, the newest 50 runs |

`delegate_status` accepts `run` or `lane` to narrow the view. With `run` it
reads only that run, prints what it waits on and its review rows, and prints no
lane line. Without `run` it returns the newest 50 runs, prints how many older
runs it left out, and lists what needs a person first.

A launch needs a host model. When the session has no model and the definition
sets none, the launch fails with `HostModelMissing` before a task or a run is
written. The error names the definition, `model.provider` and `model.modelId`.

A launch waits up to `defaults.launchWaitMs`, which is 10 minutes by default.
It returns the answer for a single run, or the group summary for a fanout or
review. The result names the run id. When the child parks on an approval gate,
it returns `waiting` with the gate names. When the deadline passes, it returns
`running` or `queued` with the run id, and the run keeps working.

The prompt section lists the built-in presets:

| Preset     | Tools                           |
| ---------- | ------------------------------- |
| `scout`    | `read`                          |
| `builder`  | `read`, `bash`, `write`, `edit` |
| `reviewer` | `read`                          |

Presets use the host session's model and thinking level at launch. They carry
no approval rules. Gates are opt-in and belong to the user who registers the
definition. See [Register an agent with a gate](#register-an-agent-with-a-gate).

## `/delegates`

`/delegates` lists the registered agents, the session's runs, the lane counts
and the pending gates. Each agent line names its tools and gates. The command
only reads. The three tools are the only writers.

## Register an agent with a gate

Presets carry no gates. To gate a tool, register your own definition from a Pi
extension.

Create a local package with a manifest at
`./pi-delegates-local/package.json`:

```json
{
  "name": "pi-delegates-local",
  "private": true,
  "keywords": ["pi-package"],
  "dependencies": {
    "pi-delegates": "^0.1.0"
  },
  "pi": {
    "extensions": ["./deployer.ts"]
  }
}
```

The `pi.extensions` field lists `./deployer.ts`. Pi loads that file.

Build the definition and pass it to `createDelegatesExtension`:

```ts
import { createDelegatesExtension } from "pi-delegates";
import { defineAgent } from "pi-delegates/agents";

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

export default createDelegatesExtension({ definitions: [deployer] });
```

Install the checkout as the local package's dependency. Before the first
release, the npm name does not resolve. After the release, install the npm
name:

```bash
cd ./pi-delegates-local
# Before the release is published:
npm install <checkout>/packages/delegates
# After the release:
# npm install pi-delegates
pi install ./pi-delegates-local
```

Do not also install the checkout as a Pi package. The local extension registers
the delegate tools, so a second copy registers them twice.

Call `delegate_launch`:

```json
{ "request": { "kind": "single", "agent": "deployer", "task": "deploy the service" } }
```

A matching `bash` command parks the run. Decide the run with the run id that
the launch returned. Call `delegate_control`:

```json
{ "action": "approve", "run": "<run id>", "gate": "deploy" }
```

`coding-tools` is the durable built-in coding extension. The package adds the
`gate-guard` extension when the definition has rules. A gate belongs to the
registered definition. An inline definition of the same name can narrow the
tools, but it cannot remove the rule.

## Configuration

`delegates.json` in the Pi agent directory overrides the defaults. A missing
file uses the defaults. An invalid value falls back to its default and adds a
diagnostic.

```json
{
  "caps": { "laneCap": 4, "sessionCeiling": 8 },
  "defaults": { "maxTurns": 40, "launchWaitMs": 600000 }
}
```

## Failure log

The package writes `<sessionDir>/delegates.log`, one JSON object per line. The
file records every harness report, every config diagnostic, an unverified
version note, a swallowed tool or command error, a launch with no host model,
a control refusal for a toolkit name that no longer resolves, and every wait
outcome other than `settled`. Nothing rotates the file; a session writes short
lines, so it stays small.

Each entry has `ts`, `level`, `code` and primitive fields. `code` is stable:
`report.<kind>`, `config.<problem>`, `version.unverified`,
`command.viewer_failed`, `tool.not_ready`, `launch.host_model_missing`,
`control.missing_names` or `wait.<outcome>`. `detail` holds the error message,
truncated to 200 characters. `detail` is for a person to read; no code path
parses it or classifies state from it. An entry never holds the request, the
task text, an answer, a prompt or a command.

A broken log path never fails a call: the write is dropped.

## One writer

The session store is at `<sessionDir>/delegates-<sessionId>.sqlite`. The Pi
process that owns the session is the only writer. No shipped command opens the
store. `openReadOnlyRuntime` in `src/runtime/session.ts` opens a store
read-only and runs no task. There is no cross-process locking and no store
takeover.

## Test a local build

See [TESTING.md](./TESTING.md) to run the extension from a checkout without
publishing. It covers a new session, a restart, the gate fixture and cleanup.

## Roadmap

See [ROADMAP.md](./ROADMAP.md). It lists the deferred work: the delegated-agent
skills toolkit, scripted workflows, MCP, late revocation, the CLI and the panel.
It also records the wider failure log and the bounded reads that wait for a
second reader.
