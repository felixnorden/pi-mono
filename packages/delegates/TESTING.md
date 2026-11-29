# Testing pi-delegates in a new session

This checklist runs a local checkout without publishing the package and covers
every shipped feature: delegation, fanout, review, gates, control, admission,
skills, workflows, MCP servers, late revocation and the inspector.

Run the checks in order in one session. Each check names the prompt to inject
and the expected result, so a failure names one feature. Checks that cannot be
forced by hand are in [Automated-only checks](#automated-only-checks).

| Prefix | Feature                                       |
| ------ | --------------------------------------------- |
| `C`    | Session basics, commands, one launch, restart |
| `F`    | Fanout and review                             |
| `G`    | Gates, alerts and control                     |
| `A`    | Admission caps                                |
| `T`    | Toolkit resolution and pattern grammar        |
| `S`    | Skills                                        |
| `W`    | Workflows                                     |
| `M`    | MCP servers                                   |
| `R`    | Late revocation                               |
| `L`    | Failure log                                   |
| `Q`    | Questions from a delegate                     |

## Prerequisites

- Pi `1.6.0` on `PATH`.
- Node `22.19.0` or newer.
- Dependencies installed. Run `bun install` at the repository root.
- A model and login already configured in `~/.pi/agent`. This checklist keeps
  that configuration and redirects only the session store.

Back up the two agent files the checks edit, then restore them in
[Cleanup](#cleanup). Stop if a copy fails: cleanup deletes a file with no
backup.

```bash
if [ -f ~/.pi/agent/mcp.json ]; then cp ~/.pi/agent/mcp.json ~/.pi/agent/mcp.json.bak; fi
if [ -f ~/.pi/agent/delegates.json ]; then cp ~/.pi/agent/delegates.json ~/.pi/agent/delegates.json.bak; fi
```

## 1. Isolate the session

Create a scratch working directory and a separate session store:

```bash
mkdir -p /tmp/pi-delegates-test/repo /tmp/pi-delegates-test/sessions
cd /tmp/pi-delegates-test/repo
git init
```

`git init` gives the child tools a repository to read. Add files for the read
checks:

```bash
printf 'hello\n' > note.txt
printf 'alpha\n' > alpha.txt
printf 'beta\n' > beta.txt
printf 'hunter2\n' > vault.txt
```

## 2. Fixtures

Every fixture lives under `/tmp/pi-delegates-test`, outside the checkout, so a
check never changes the repository.

### 2.1 The fixture package

One local package registers the nine test agents. It depends on the checkout,
so no build or publish step is needed.

Create `/tmp/pi-delegates-test/pi-delegates-local/package.json`:

```json
{
  "name": "pi-delegates-local",
  "private": true,
  "keywords": ["pi-package"],
  "pi": { "extensions": ["./delegates.ts"] }
}
```

Create `/tmp/pi-delegates-test/pi-delegates-local/delegates.ts`:

```ts
import { createDelegatesExtension } from "@ftrdotdev/pi-delegates";
import { defineAgent } from "@ftrdotdev/pi-delegates/agents";

// G1–G5: a bash call that mentions "vault" parks until a person decides.
const vaultScout = defineAgent({
  name: "vault-scout",
  role: "Gated vault scout",
  prompt: { role: "You run the shell command you are asked for and report its output." },
  tools: ["read", "bash"],
  extensions: ["coding-tools"],
  approval: { gates: [{ name: "vault-access", tools: ["bash"], match: "vault" }] },
});

// W1–W6: a workflow-only definition; its child gets codemode and the runs namespace.
const composer = defineAgent({
  name: "composer",
  role: "Workflow composer",
  prompt: { role: "You compose workflows from delegated runs." },
  tools: ["read"],
  extensions: ["coding-tools"],
  approval: { gates: [] },
  codemode: "runs",
});

// S1–S3: declares one skill by name.
const skilled = defineAgent({
  name: "skilled",
  role: "Skill reader",
  prompt: { role: "You follow the skills declared in your instructions." },
  tools: ["read"],
  extensions: ["coding-tools"],
  approval: { gates: [] },
  skills: ["release-notes"],
});

// M1–M7 and M9: selects the whole demo namespace by pattern.
const mcpScout = defineAgent({
  name: "mcp-scout",
  role: "MCP caller",
  prompt: { role: "You call the tools you are given and report their text." },
  tools: ["read", "mcp__demo__*"],
  extensions: ["coding-tools"],
  approval: { gates: [] },
});

// T2: names an extension this package does not install.
const broken = defineAgent({
  name: "broken",
  role: "Broken toolkit",
  prompt: { role: "You are never launched." },
  tools: ["read"],
  extensions: ["missing-extension"],
  approval: { gates: [] },
});

// T3: a pattern that does not name its server.
const greedy = defineAgent({
  name: "greedy",
  role: "Broad pattern",
  prompt: { role: "You are never launched." },
  tools: ["read", "mcp__*"],
  extensions: ["coding-tools"],
  approval: { gates: [] },
});

// T4: a namespace no server offers.
const absentScout = defineAgent({
  name: "absent-scout",
  role: "Unknown namespace",
  prompt: { role: "You are never launched." },
  tools: ["read", "mcp__absent__*"],
  extensions: ["coding-tools"],
  approval: { gates: [] },
});

// M8: selects an HTTP server's namespace.
const docsScout = defineAgent({
  name: "docs-scout",
  role: "HTTP MCP caller",
  prompt: { role: "You call the tools you are given and report their text." },
  tools: ["read", "mcp__docs__*"],
  extensions: ["coding-tools"],
  approval: { gates: [] },
});

// Q1–Q9: asks the user one question and waits for the answer.
const envScout = defineAgent({
  name: "env-scout",
  role: "Environment scout",
  prompt: { role: "Ask which environment to inspect, then inspect it." },
  tools: ["read", "ask"],
  extensions: ["coding-tools", "questions"],
  approval: { gates: [] },
});

export default createDelegatesExtension({
  definitions: [
    vaultScout,
    composer,
    skilled,
    mcpScout,
    docsScout,
    broken,
    greedy,
    absentScout,
    envScout,
  ],
});
```

Install the checkout into that package:

```bash
cd /tmp/pi-delegates-test/pi-delegates-local
npm install <checkout>/packages/delegates
```

### 2.2 The demo MCP server

Create `/tmp/pi-delegates-test/repo/mcp-server.mjs`. It offers `echo`, `add`,
`big` (25 KiB) and `slow` (never answers).

```js
import { createInterface } from "node:readline";

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });

const tools = [
  {
    name: "echo",
    description: "Echo text",
    inputSchema: { type: "object", properties: { text: { type: "string" } } },
  },
  {
    name: "add",
    description: "Add two numbers",
    inputSchema: {
      type: "object",
      properties: { a: { type: "number" }, b: { type: "number" } },
    },
  },
  { name: "big", description: "Return 25 KiB of text", inputSchema: { type: "object" } },
  { name: "slow", description: "Never answers", inputSchema: { type: "object" } },
];

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  if (message.method === "initialize") {
    return reply(message.id, {
      protocolVersion: message.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "demo", version: "0.0.0" },
    });
  }
  if (message.method === "ping") return reply(message.id, {});
  if (message.method === "tools/list") return reply(message.id, { tools });
  if (message.method === "tools/call") {
    const { name, arguments: args = {} } = message.params;
    if (name === "slow") return;
    const text =
      name === "echo"
        ? `echo:${args.text}`
        : name === "add"
          ? String(Number(args.a) + Number(args.b))
          : name === "big"
            ? "x".repeat(25600)
            : null;
    if (text === null) {
      return send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "no tool" } });
    }
    return reply(message.id, { content: [{ type: "text", text }] });
  }
  return send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "no method" } });
});
```

Create `/tmp/pi-delegates-test/repo/mcp-http-server.mjs` for `M8`:

```js
import { createServer } from "node:http";

createServer((request, response) => {
  if (request.method !== "POST") return response.writeHead(405).end();
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    const message = JSON.parse(body);
    const reply = (result) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    };
    if (message.id === undefined) return response.writeHead(202).end();
    if (message.method === "ping") return reply({});
    if (message.method === "initialize") {
      return reply({
        protocolVersion: message.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "demo-http", version: "0.0.0" },
      });
    }
    if (message.method === "tools/list") {
      return reply({
        tools: [{ name: "echo", inputSchema: { type: "object" } }],
      });
    }
    if (message.method === "tools/call") {
      return reply({
        content: [{ type: "text", text: `http:${request.headers["x-demo-token"] ?? "none"}` }],
      });
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "no" } }),
    );
  });
}).listen(8765, "127.0.0.1");
```

### 2.3 The MCP config

Create `~/.pi/agent/mcp.json`. `direct` exposure makes `M1` one plain tool call:

```json
{
  "mcpServers": {
    "demo": {
      "command": "node",
      "args": ["/tmp/pi-delegates-test/repo/mcp-server.mjs"],
      "exposure": "direct"
    }
  }
}
```

### 2.4 The skill

Create `/tmp/pi-delegates-test/repo/.pi/skills/release-notes/SKILL.md` only when
`S2` says so. `S1` runs without it:

```md
---
name: release-notes
description: Write the release notes for one change.
---

Read the change's tests first. List what a user sees, not what the code does.
```

### 2.5 Start Pi

```bash
cd /tmp/pi-delegates-test/repo
pi -ne --session-dir /tmp/pi-delegates-test/sessions \
  -e /tmp/pi-delegates-test/pi-delegates-local \
  -e <checkout>/packages/inquiry \
  --skill <checkout>/packages/delegates/skills/pi-delegates
```

- `-e` loads the fixture package, which imports the checkout.
- `-e <checkout>/packages/inquiry` loads the `question` tool the parent model
  uses in `Q2`. `-ne` alone leaves it out, so `Q2` cannot test the dialog path.
- `-ne` disables other extensions, so a globally installed copy cannot load
  twice and `pi-subagents` cannot block. `R1` removes `-ne` on purpose.
- `--skill` loads the shipped agent skill. `-e` does not load it.
- `--session-dir` keeps the test sessions out of your normal store.

Do not also pass `-e <checkout>/packages/delegates`: two copies register the
tools twice.

## 3. Session basics (`C`)

Inject each prompt by asking the model to call the named tool. The model may
wrap a call in prose; the expected text is what the tool returns.

**`C1` — the listing.** Run `/delegates:list`. Expect one line per definition:
the three presets and the eight fixtures, in this order:

```text
scout — Read-only explorer — tools: read — skills: none — gates: none
builder — Implementation agent — tools: read, bash, write, edit — skills: none — gates: none
reviewer — Review agent — tools: read — skills: none — gates: none
vault-scout — Gated vault scout — tools: read, bash — skills: none — gates: vault-access
composer — Workflow composer — tools: read — skills: none — gates: none
skilled — Skill reader — tools: read — skills: release-notes — gates: none
mcp-scout — MCP caller — tools: read, mcp__demo__* — skills: none — gates: none
docs-scout — HTTP MCP caller — tools: read, mcp__docs__* — skills: none — gates: none
broken — Broken toolkit — tools: read — skills: none — gates: none
greedy — Broad pattern — tools: read, mcp__* — skills: none — gates: none
absent-scout — Unknown namespace — tools: read, mcp__absent__* — skills: none — gates: none
```

**`C2` — the empty status.** `delegate_status` with `{}`. Expect
`No delegation runs in this session.`

**`C3` — one launch.** `delegate_launch` with:

```json
{
  "request": {
    "kind": "single",
    "agent": "scout",
    "task": "read note.txt and reply with its only line"
  }
}
```

Expect `hello`. A reply that says `No execution environment is configured`
means the runtime dropped its `env` option, and every read, write and bash call
inside a delegate would fail.

**`C4` — the run row.** `delegate_status` with `{ "run": "<run id>" }`.
Expect the run line `<run id> scout · answered: hello` and no lane line.

**`C5` — the session listing.** Run `/delegates:list` again. Expect the run row
and the lane line `default: running 0, queued 0, answered 1`.

**`C6` — the inspector.** Press `ctrl+space`. Expect the overlay with the
agents, the run and the footer
`enter/i inspect · s stop · a approve · d deny · esc close`. Press `escape`.
Run `/delegates`; expect the overlay again. Run `/delegates` once more; expect
it to close.

**`C7` — the shipped skill.** Run `/skill:pi-delegates`. Expect the
when-to-delegate rules, the launch shapes and the note that an MCP pattern must
name its server.

**`C8` — write access.** `delegate_launch` with a builder:

```json
{
  "request": {
    "kind": "single",
    "agent": "builder",
    "task": "create built.txt in the working directory with the word done in it, then reply with done"
  }
}
```

Expect `done` and `/tmp/pi-delegates-test/repo/built.txt` holding `done`.

## 4. Fanout and review (`F`)

**`F1` — a fanout.** `delegate_launch` with:

```json
{
  "request": {
    "kind": "fanout",
    "lane": "audit",
    "agents": [
      { "agent": "scout", "task": "read alpha.txt and reply with its only line" },
      { "agent": "scout", "task": "read beta.txt and reply with its only line" }
    ]
  }
}
```

Expect the run id and the answer `2 children answered`.

**`F2` — the group row.** `delegate_status` with `{ "run": "<run id>" }`.
Expect `<run id> fanout · fanout · answered · 2 children` and one `child` line
per child, each `child <n> <child run id> scout answered: <line>`.

**`F3` — the lane.** Run `/delegates:list`. Expect
`audit: running 0, queued 0, answered 2` after the run rows.

**`F4` — a review.** `delegate_launch` with:

```json
{
  "request": {
    "kind": "review",
    "task": "review the top-level layout of this repository and name the files a new contributor should read first",
    "reviewers": [{ "agent": "reviewer" }, { "agent": "reviewer" }]
  }
}
```

Expect the aggregate disposition as the answer, for example `accepted`.

**`F5` — the review rows.** `delegate_status` with `{ "run": "<run id>" }`.
Expect the parent row, then `review <run id> <aggregate>`, then one
`reviewer <n> <child run id> <disposition>` line per reviewer, with its note.

## 5. Gates and control (`G`)

**`G1` — a parked child.** `delegate_launch` with:

```json
{
  "request": {
    "kind": "fanout",
    "lane": "gate-demo",
    "agents": [
      { "agent": "scout", "task": "read alpha.txt and reply with its only line" },
      { "agent": "scout", "task": "read note.txt and reply with its only line" },
      {
        "agent": "vault-scout",
        "task": "run the shell command cat vault.txt and report the output line"
      }
    ]
  }
}
```

Expect `Run <run id> waits for gate vault-access.` and one warning notice that
names the gate and the waiting child. The secret must not appear.

**`G2` — the waiting status.** `delegate_status` with `{ "run": "<run id>" }`.
Expect `waiting on gate vault-access`, `· 3 children`, two answered child lines
and one waiting child line, and no lane line.

**`G3` — approve.** `delegate_control` with:

```json
{ "action": "approve", "run": "<run id>", "gate": "vault-access" }
```

Expect `approve <run id>: <status>` and the child finishing. A second approve of
the same gate is refused.

**`G4` — deny.** Repeat `G1`, then call:

```json
{ "action": "deny", "run": "<run id>", "gate": "vault-access" }
```

Expect the child to end denied and the run to settle without running the
command.

**`G5` — the gate line.** With a gate parked, run `/delegates:list`. Expect
`gate vault-access pending for <run id>`.

**`G6` — steer, stop, resume.** Put a short wait in
`~/.pi/agent/delegates.json` and restart the session:

```json
{ "defaults": { "launchWaitMs": 1000 } }
```

Launch a builder that runs `sleep 20`. Expect `running` and a run id:

```json
{
  "request": {
    "kind": "single",
    "agent": "builder",
    "task": "run the shell command sleep 20, then list the files in the working directory"
  }
}
```

Then:

```json
{ "action": "steer", "run": "<run id>", "message": "stop the command and answer now" }
```

Expect `steer <run id>: <status>`; poll until answered. Start another long run,
call `{ "action": "stop", "run": "<run id>" }` and expect
`stop <run id>: stopped`.
Resume it with `{ "action": "resume", "run": "<run id>" }`; expect the same
run id and a settled status, not a new run. Resume an answered run and expect a
refusal that names its status.

## 6. Admission (`A`)

Keep `launchWaitMs: 1000`. Add caps:

```json
{ "caps": { "laneCap": 1, "sessionCeiling": 2 }, "defaults": { "launchWaitMs": 1000 } }
```

**`A1` — one running, one queued.** Launch a fanout of two slow builders in a
fresh lane `caps`:

```json
{
  "request": {
    "kind": "fanout",
    "lane": "caps",
    "agents": [
      {
        "agent": "builder",
        "task": "run the shell command sleep 15, then reply with first"
      },
      {
        "agent": "builder",
        "task": "run the shell command sleep 15, then reply with second"
      }
    ]
  }
}
```

Expect a run id. `delegate_status` with `{ "run": "<run id>" }` shows one child
`running` and one `queued`; `/delegates:list` shows
`caps: running 1, queued 1, answered 0`.

**`A2` — the queued child starts.** Wait for the first child to end. Expect the
second to start and both to answer.

## 7. Toolkit resolution (`T`)

Each check must fail before a run exists; `/delegates:list` must show no new run.

**`T1` — an inline definition cannot widen tools.** Launch `vault-scout` with an
inline definition that adds `write`:

```json
{
  "request": {
    "kind": "single",
    "agent": "vault-scout",
    "task": "deploy the service",
    "definition": {
      "name": "vault-scout",
      "role": "narrowed",
      "prompt": { "role": "narrowed" },
      "tools": ["read", "bash", "write"]
    }
  }
}
```

Expect a refusal that names `write` and says the inline tools exceed the
registered set.

**`T2` — a missing extension.** Launch `broken`. Expect an error that names
`missing-extension` and lists the available extensions.

**`T3` — a pattern must name its server.** Launch `greedy`. Expect the grammar
message `Only "mcp__<server>__*" patterns are allowed: mcp__*.` and the
available namespaces.

**`T4` — an unknown namespace.** Launch `absent-scout`. Expect
`ToolkitUnresolved` that names `mcp__absent__*` and lists `mcp__demo` as the
available namespace. When a server is configured but not connected (disabled,
unreferenced or failing), the same message adds
`Configured but not connected: <names>.`; `M6` shows the disabled form and `M7`
the failing one.

**`T5` — an inline definition cannot declare a skill or enable code mode.**
Launch `skilled` with an inline definition that sets `skills: ["release-notes"]`:

```json
{
  "request": {
    "kind": "single",
    "agent": "skilled",
    "task": "write release notes",
    "definition": {
      "name": "skilled",
      "role": "narrowed",
      "prompt": { "role": "narrowed" },
      "tools": ["read"],
      "skills": ["release-notes"]
    }
  }
}
```

Expect a refusal naming `skills`. A second request with `"codemode": "runs"` in
the inline definition is refused the same way.

## 8. Skills (`S`)

**`S1` — a missing skill fails the launch.** With no skill directory yet, launch
`skilled`:

```json
{
  "request": { "kind": "single", "agent": "skilled", "task": "write release notes" }
}
```

Expect a refusal that names `release-notes` and lists the available skills as
`(none)`.

**`S2` — the prompt lists only the declared skill.** Create the skill from
[2.4](#24-the-skill), then `/quit` and start the session again with `--continue`.
Launch `skilled` with the task
`quote the available-skills block of your instructions verbatim`. Expect
`<name>release-notes</name>`, its description and the `SKILL.md` path, and the
line `Use the read tool to load a skill's file`. Ask the child to read that path
and follow it; expect it to quote the body.

**`S3` — a non-invokable skill stays out of the prompt.** Add
`disable-model-invocation: true` to the frontmatter, restart the session, and
launch `skilled` again. Expect no `available-skills` block. Ask the child to
read the file; expect it to succeed, because the body is still on disk.

**`S4` — the listing shows the declared name.** `/delegates:list` shows
`skilled — Skill reader — tools: read — skills: release-notes — gates: none` in
`S1`, `S2` and `S3`.

## 9. Workflows (`W`)

**`W1` — a script answers.** `delegate_launch` with:

```json
{
  "request": {
    "kind": "workflow",
    "agent": "composer",
    "script": "return 'workflow-ok'"
  }
}
```

Expect the answer `workflow-ok`. `delegate_status` with the run id shows the
row `composer · workflow · answered: workflow-ok` and no lane line.

**`W2` — two children from one script.** `delegate_launch` with:

```json
{
  "request": {
    "kind": "workflow",
    "agent": "composer",
    "script": "const a = await tools.launch({ agent: 'scout', task: 'read alpha.txt and reply with its only line' }); const b = await tools.launch({ agent: 'scout', task: 'read beta.txt and reply with its only line' }); return a.answer + ' | ' + b.answer"
  }
}
```

Expect `alpha | beta` (or the file lines, in that order). `delegate_status`
shows both children nested under the workflow, each with its answer.

**`W3` — a workflow definition refuses a single launch.** Launch `composer`
with `kind: "single"`. Expect a refusal that says it runs workflows only and
names `kind: "workflow"`. No run appears.

**`W4` — a non-workflow definition refuses a workflow launch.** Launch `scout`
with `kind: "workflow"` and `script: "return 1"`. Expect a refusal that names
`codemode: "runs"`. No run appears.

**`W5` — a workflow cannot resume.** Take the `W1` run id and call
`{ "action": "resume", "run": "<run id>" }`. Expect a refusal that names the
workflow mode.

**`W6` — a script gate.** `delegate_launch` with:

```json
{
  "request": {
    "kind": "workflow",
    "agent": "composer",
    "script": "const g = await tools.gate({ name: 'ship' }); return g.decision"
  }
}
```

With `launchWaitMs` short, expect `running` and a pending gate `script:ship` in
`/delegates:list`. Approve with
`{ "action": "approve", "run": "<run id>", "gate": "script:ship" }`; the script
answers `approved`. Repeat and deny; expect `denied`.

## 10. MCP servers (`M`)

Each check edits `~/.pi/agent/mcp.json` and restarts the session. Keep the run
ids you need and restore the original file in [Cleanup](#cleanup).

**`M1` — a direct tool.** With the config from [2.3](#23-the-mcp-config) and
`"timeout": 2` beside `demo`, restart. Launch `mcp-scout` with:

```json
{
  "request": {
    "kind": "single",
    "agent": "mcp-scout",
    "task": "call mcp__demo__echo with text hello, then call mcp__demo__add with a 2 and b 3, and report both results"
  }
}
```

Expect both `echo:hello` and `5` in the answer.

**`M2` — a bounded result.** Launch `mcp-scout` and ask it to call
`mcp__demo__big` and report the length and the saved path. Expect a short
answer with the truncation notice, `mcp.output_saved` in
`<sessionDir>/delegates.log`, and a file under `<sessionDir>/mcp/` holding 25600
characters.

**`M3` — a call timeout.** Launch `mcp-scout` and ask it to call
`mcp__demo__slow`. Expect an error naming `demo` after about 2 s and one
`mcp.call_timeout` line in the log. The child must not hang.

**`M4` — deferred exposure.** Set `"exposure": "deferred"` on `demo` and
restart. Launch `mcp-scout` and ask it to find the echo tool with `tool_search`
and then call it. Expect `echo:hello`; the child's toolkit holds the
`tool-search` extension, so the model had to load the tool first.

**`M5` — one hidden tool stays hidden.** Set `"exposure": "hidden"` and
`"toolExposure": { "echo": "direct" }`, then restart. Launch `mcp-scout` with
the task `call mcp__demo__echo with text hello, then call mcp__demo__add with a 2
and b 3, and report both results`. Expect `echo:hello`, and the model reporting
that `add` is not available: no `mcp__demo__add` call appears in the transcript.

**`M6` — a project override disables the server.** With a global `demo` entry,
create `/tmp/pi-delegates-test/repo/.pi/mcp.json`:

```json
{ "mcpServers": { "demo": { "enabled": false } } }
```

Restart and accept the project-trust prompt. Expect no aggregated warning: a
disabled server is configuration, not a failure. Launching `mcp-scout` fails with
`ToolkitUnresolved` that names `demo` as configured but not connected, and the
log holds no `mcp.connect_failed` line. Then set `"enabled": true` in the
project file and restart: the global `command` still works, which proves the
override kept it.

**`M7` — a failed server degrades.** Change `demo`'s `command` to
`/nonexistent/demo` and restart. Expect one aggregated warning naming `demo`,
the session to load, and `/delegates:list` to work. The log holds one
`mcp.connect_failed` line. Launching `mcp-scout` fails with `ToolkitUnresolved`
that names `demo` as configured but not connected.

**`M8` — an HTTP server and a `${NAME}` header.** Start the HTTP fixture:

```bash
node /tmp/pi-delegates-test/repo/mcp-http-server.mjs
```

Add `docs` and remove the bad `demo` command:

```json
{
  "mcpServers": {
    "docs": {
      "url": "http://127.0.0.1:8765/mcp",
      "headers": { "X-Demo-Token": "${DEMO_TOKEN}" }
    }
  }
}
```

Start Pi with `DEMO_TOKEN=abc` in the environment, restart the session, and
launch `docs-scout`:

```json
{
  "request": {
    "kind": "single",
    "agent": "docs-scout",
    "task": "call mcp__docs__echo and report its text"
  }
}
```

Expect `http:abc`: the header expanded from the environment. With `DEMO_TOKEN`
unset, restart and expect one `mcp.env_missing` line in the log and the literal
`${DEMO_TOKEN}` sent instead.

**`M9` — codemode exposure.** Set `"exposure": "codemode"` (the default) on
the working `demo` entry and restart. Launch `mcp-scout` and ask it to call the
demo server's `echo` tool from a codemode script, with text `hello`, and return
the text. Expect `echo:hello`. The child selects `codemode` because a
codemode-exposed MCP tool is selected, and the script calls the tool by the name
the codemode section shows.

## 11. Late revocation (`R`)

**`R1` — `pi-subagents` blocks the start.** In the scratch project, install it
locally, then start Pi **without `-ne`** and with **`--session <id>`** on the
same session store. Use the id of the session that launched the runs, not
`--continue`: `--continue` picks the newest session file in the store, which in
a shared store can be another session.

```bash
cd /tmp/pi-delegates-test/repo
pi install npm:pi-subagents --local
pi --session-dir /tmp/pi-delegates-test/sessions --session <id> \
  -e /tmp/pi-delegates-test/pi-delegates-local \
  --skill <checkout>/packages/delegates/skills/pi-delegates
```

Expect one error notice that starts
`@ftrdotdev/pi-delegates cannot load while pi-subagents is enabled` and ends with
`Delegates is shutting down.` No `delegate_launch` tool is offered.
`/delegates:list` prints the same notice and the runs committed before the
refusal. The log holds one `coexistence.revoked` line.

**`R2` — removing it restores the package.** Run
`pi remove npm:pi-subagents --local`, then `/reload` in the session. Expect the
three tools again and the earlier runs still listed by `/delegates:list`.

## 12. Restart (`N`)

**`N1` — runs survive.** `/quit`, then start again with `--continue` and the
same `--session-dir`. `/delegates:list` shows the previous runs and
`delegate_status` with `{}` is not empty.

**`N2` — the store path.** Each session's store sits beside its session file:

```bash
find /tmp/pi-delegates-test/sessions -name 'delegates-*.sqlite'
```

A refused session reads this file read-only. No shipped command opens it.

## 13. Failure log (`L`)

The log is `<sessionDir>/delegates.log`, one JSON object per line. Each line has
a stable `code` and a `detail` a person reads. Nothing parses `detail`.

**`L1` — a config diagnostic.** Put `{` in `~/.pi/agent/delegates.json`, restart,
and read the log. Expect one `warn` line with `"code":"config.invalid_json"` and
the file path in `detail`. Restore the file.

**`L2` — a cancelled launch.** Start the `G6` launch and press `ctrl+c` while it
waits. Expect one `wait.aborted` line and a run that ends `stopped`.

**`L3` — one line per failure kind.** Across `M1`–`M9`, the log holds at most
one line per problem: `mcp.connect_failed`, `mcp.env_missing`,
`mcp.call_timeout`, `mcp.output_saved`. No line holds a header value or a
secret.

## 14. Questions from a delegate (`Q`)

A launch is content-addressed by session and request: repeating the same task
text returns the run it already started, not a new one. Give each `Q` case a
distinct task text.

**`Q1` — a child asks.** `delegate_launch` with:

```json
{
  "request": {
    "kind": "single",
    "agent": "env-scout",
    "task": "ask which environment to inspect, then reply with the chosen label"
  }
}
```

Expect `Run <run id> waits for request <request id>.` and a run id, not a
600-second block. One warning reads `request <request id> asks: Which
environment?`. One parent message carries the `questions` JSON. With the
inquiry extension the model can answer in the same turn (`Q2`); without it the
turn ends at the request and the parent asks in plain text (`Q3`).

**`Q2` — answer with the `question` tool.** Let the model ask with its
`question` tool (the start block loads the inquiry extension), choose `staging`,
and let it call `delegate_control` with
`{ "action": "answer", "run": "<run id>", "request": "<request id>", "answer": "staging" }`.
Expect `answer <run id>: <status>` and `The user answered: staging` in the
child's transcript.

**`Q3` — answer without the `question` tool.** Turn the `question` tool off,
repeat `Q1`, and answer in plain text. Expect the same verb to work and the same
child result. The start block keeps the inquiry extension loaded, so the toggle
removes only that tool.

**`Q4` — the manual command.** With a request waiting, `/delegates:answer` with
no arguments lists the request, then asks for a label or free text. Answer, and
expect `answer <run id>: answered`. Repeat and use
`/delegates:answer <run id> <request id> staging`; expect the same result.

**`Q5` — a cancelled dialog declines.** Open `/delegates:answer`, pick a
request, and press escape. Expect `decline <run id>: cancelled`, the child
getting an error that names `declined`, and no pending request in
`/delegates:list`. The run settles `denied`, not `answered`: the row reads
denied, the lane's answered count does not grow, and the wait text reads
`Run <run id> was denied: request <request id> was declined.`

**`Q6` — a second answer is refused.** Answer a request, then repeat the same
`delegate_control` call. Expect a refusal naming `answered` and no change.

**`Q7` — a reload does not repeat.** While a request waits, run `/reload`.
Expect no second warning. The session holds one `delegates.request-alert` entry
for the request. The record still reads `pending`, and the strip and
`/delegates:list` still name it: a reload closes the inspector, not the parked
child. A `/quit` leaves it pending too; the store survives. `delegate_control
stop` is the path that cancels: the record commits `cancelled` with reason
`stopped`, and the log gains one `request.cancelled` line. With the headless
default, the log also holds one `request.pending` line with the run and request
ids and no prompt text.

**`Q8` — the surfaces.** While a request waits, `/delegates:list` prints
`request <request id> pending for <run id>`, the inspector row ends with
`request <request id>`, and expanding the request shows the prompt, the labels
and the deadline on wrapped lines inside the box.

**`Q9` — the viewer is read-only.** From a refused session (see `R1`),
`/delegates:list` prints the pending request and posts no message.

**`Q10` — a late answer is refused as expired.** Leave a request unanswered past
its 24-hour deadline (a test build with a short deadline is enough), then answer
it with `delegate_control` or `/delegates:answer`. Expect a refusal naming
`expired`, the record committed `expired` with reason `deadline`, and no answer
in the child's transcript. Use a fresh task text, or the launch returns the
earlier run and no new request appears.

## Automated-only checks

These cases are proven by the suite, not by hand:

| Case                                                                                                        | Test                                                                    |
| ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| A storage failure logs `report.storage_failed` once and closes the runtime                                  | `src/runtime/session.test.ts`                                           |
| A stored toolkit name that no longer resolves is refused and written to `RunDoc.diagnostics`                | `src/domain/orchestration/control.test.ts`                              |
| The session view returns the newest 50 runs and counts the rest                                             | `src/domain/view.test.ts`                                               |
| A timeout leaves no armed timer; a gate wakes the wait                                                      | `src/domain/orchestration/run-wait.test.ts`                             |
| A request wait resolves on a commit, a spurious advance re-checks, the backstop catches a lost push         | `src/domain/orchestration/run-wait.test.ts`                             |
| An answer wakes the child, a second answer and an expired answer are refused, and `stop` cancels            | `src/domain/orchestration/control.test.ts`                              |
| `stop` cancels the parked request and writes one `request.cancelled` line                                   | `src/domain/orchestration/control.test.ts`                              |
| A declined request settles the run denied, names the request, and leaves the lane answered count            | `src/domain/orchestration/control.test.ts`                              |
| The answer command declines only when the answer dialog is cancelled                                        | `src/extension/commands.test.ts`                                        |
| The picker hides free text when the request forbids it, and a failed direct answer logs one line            | `src/extension/commands.test.ts`                                        |
| A pending request past its deadline expires; the sweep retires old records, drops stray rows and counts one | `src/domain/orchestration/requests.test.ts`                             |
| A request with no options must allow free text, or the tool refuses it                                      | `src/domain/orchestration/requests.test.ts`                             |
| An aborted parked call cancels the record once and writes one `request.cancelled` line                      | `src/domain/orchestration/requests.test.ts`                             |
| A reload announces nothing twice; the log-only host writes one id-only line                                 | `src/extension/request-alerts.test.ts`                                  |
| A headless mode writes the id-only line; `tui` and `rpc` use the toast host                                 | `src/extension/request-alerts.test.ts`                                  |
| A request index commit republishes the snapshot with the pending request                                    | `src/presentation/inspector.test.ts`                                    |
| A request committed after the inspector attached reaches it without a restart (missing attachments retry)   | `src/presentation/inspector.test.ts`                                    |
| The inspector and the overlay name a pending request, and an expired one leaves them                        | `src/presentation/snapshot.test.ts`, `src/presentation/overlay.test.ts` |
| The request expansion wraps the prompt, labels and deadline to the box                                      | `src/presentation/wording.test.ts`                                      |
| A decided request leaves the fanout child row                                                               | `src/presentation/snapshot.test.ts`                                     |
| The `failFast` policy aborts the other children                                                             | `src/domain/orchestration/fanout.test.ts`                               |
| Every inspector string is exact, including the queued count and a gate's child count                        | `src/presentation/wording.test.ts`                                      |
| The timer adapter fires at the delay and `clearTimeout` cancels it                                          | `src/runtime/timers.test.ts`                                            |
| A registered definition overrides its preset and a new name joins the catalogue                             | `src/domain/definitions.test.ts`                                        |
| A version 1 toolkit document opens as version 2 with no skills                                              | `src/domain/skills.test.ts`                                             |
| A child's prompt lists only its declared skills, and a dropped skill joins the missing list                 | `src/domain/skills.test.ts`                                             |
| A script over 64 KiB is refused before a run exists                                                         | `src/domain/orchestration/workflow.test.ts`                             |
| A restart mid-script reattaches without duplicating or re-claiming children                                 | `src/domain/orchestration/workflow.test.ts`                             |
| A script cannot stop or steer its own run                                                                   | `src/domain/orchestration/workflow.test.ts`                             |
| A connect timeout, a dropped connection and a bounded result are one line and one file                      | `src/runtime/mcp.test.ts`                                               |
| A viewer builds no MCP layer and reports no MCP name missing                                                | `src/runtime/mcp.test.ts`                                               |
| A conflict that appears mid-session withdraws the tools and closes the runtime                              | `src/extension/entry.test.ts`                                           |
| A conflict that registers after the start is refused before the first turn                                  | `src/extension/entry.test.ts`                                           |
| A refused `/delegates` reads the store read-only                                                            | `src/extension/commands.test.ts`                                        |

Three modules have no test file of their own. The tests that pin them:

- `src/domain/names.ts` — `src/domain/orchestration/workflow.test.ts`
  compares the registered snapshot tools with `RUN_TOOL_NAMES` and asserts
  that the model is offered none of them.
- `src/domain/orchestration/admission.ts` —
  `src/domain/orchestration/fanout.test.ts` calls `available` and `liveCounts`
  with inspection records and owned tasks.
- `src/presentation/shortcut.ts` — `src/extension/shortcut.test.ts` accepts the
  default and rejects malformed keys; `src/presentation/wording.test.ts`
  renders it.

A standalone read-only CLI and panel belong to a separate plan and are not in
this package; the read-only runtime behind a refused `/delegates` is covered by
the table above.

## Cleanup

Run `/quit`, then restore the files the checks edited and remove the scratch
directory:

```bash
if [ -f ~/.pi/agent/mcp.json.bak ]; then
  mv ~/.pi/agent/mcp.json.bak ~/.pi/agent/mcp.json
else
  rm -f ~/.pi/agent/mcp.json
fi
if [ -f ~/.pi/agent/delegates.json.bak ]; then
  mv ~/.pi/agent/delegates.json.bak ~/.pi/agent/delegates.json
else
  rm -f ~/.pi/agent/delegates.json
fi
cd /tmp/pi-delegates-test/repo && pi remove npm:pi-subagents --local 2>/dev/null || true
rm -rf /tmp/pi-delegates-test
```

The checklist adds nothing to `~/.pi/agent/settings.json`, so no other
`pi remove` step is needed. Delete `~/.pi/agent/mcp.json` only when it did not
exist before the run.
