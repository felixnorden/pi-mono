# Testing pi-delegates in a new session

This checklist runs a local checkout without publishing the package. It covers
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
| `P`    | The process probe                             |
| `I`    | The idle reap                                 |

## Prerequisites

- Pi `^1.8.0` on `PATH`.
- Node `22.19.0` or newer.
- Dependencies installed. Run `bun install` at the repository root.
- A model and login already configured in `~/.pi/agent`. This checklist keeps
  that configuration and redirects only the session store.

The session now runs as two kinds of process, and the checks below read both.

- The supervisor owns the control plane, `<sessionDir>/delegates-control.sqlite`,
  the one socket and every decision. `N3` lists the control plane and the
  per-run stores.
- One child process per run owns that run's store,
  `<sessionDir>/runs/<runId>.sqlite`, its lock file, its MCP connections, its
  execution environment and its scheduler. A session with N children therefore
  runs N child processes.
- MCP connections multiply with the children, not with the session: N children
  that select an MCP server open N connections to it, so a fanout of N
  `mcp-scout` children opens N `demo` connections. `M1` runs one child; a
  fanout over the same agent runs one per child.
- `P1` proves the boundary from a script without Pi, and `I1` proves the idle
  reap by stopping a child's heartbeat.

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

Copy every fixture under `/tmp/pi-delegates-test`, outside the checkout, so a
check never changes the repository. The files live in `scripts/manual/` in the
checkout.

### 2.1 The fixture package

Copy the package, then install the checkout into it:

```bash
mkdir -p /tmp/pi-delegates-test
cp -R <checkout>/packages/delegates/scripts/manual/pi-delegates-local \
  /tmp/pi-delegates-test/pi-delegates-local
cd /tmp/pi-delegates-test/pi-delegates-local
npm install <checkout>/packages/delegates
```

`delegates.ts` registers the nine test agents, and each comment names the checks
that use the agent. The package depends on the checkout, so no build or publish
step is needed.

### 2.2 The demo MCP servers

Copy both servers into the scratch repository:

```bash
cp -R <checkout>/packages/delegates/scripts/manual/repo/. /tmp/pi-delegates-test/repo/
```

`mcp-server.mjs` offers `echo`, `add`, `big` (25 KiB) and `slow` (never answers).
`mcp-http-server.mjs` answers on `127.0.0.1:8765` for `M8`.

### 2.3 The MCP config

Copy the config to `~/.pi/agent/mcp.json`. `direct` exposure makes `M1` one plain
tool call:

```bash
cp <checkout>/packages/delegates/scripts/manual/mcp.json ~/.pi/agent/mcp.json
```

### 2.4 The skill

Copy the skill only when `S2` says so. `S1` runs without it:

```bash
mkdir -p /tmp/pi-delegates-test/repo/.pi/skills
cp -R <checkout>/packages/delegates/scripts/manual/release-notes \
  /tmp/pi-delegates-test/repo/.pi/skills/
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
the three presets and the nine fixtures, in this order:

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
env-scout — Environment scout — tools: read, ask — skills: none — gates: none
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
means the runtime dropped its `env` option. In that case every read, write and
bash call inside a delegate fails.

**`C4` — the run row.** `delegate_status` with `{ "run": "<run id>" }`.
Expect the run line `<run id> scout · answered: hello` and no lane line.

**`C5` — the session listing.** Run `/delegates:list` again. Expect the run row
and the lane line `default: running 0, queued 0, answered 1`.

**`C6` — the inspector.** Press `ctrl+space`. Expect the overlay with the
agents and the run. Expect the footer
`enter/i inspect · s stop · a approve · d deny · esc close`. Press `escape`.
Run `/delegates`. Expect the overlay again. Run `/delegates` once more. Expect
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
Expect `<run id> fanout · fanout · answered · 2 children`. Expect one `child`
line per child: `child <n> <child run id> scout answered: <line>`.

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
Expect the parent row, then `review <run id> <aggregate>`. Then expect one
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
Expect `waiting on gate vault-access` and `· 3 children`. Expect two answered
child lines and one waiting child line. Expect no lane line.

**`G3` — approve.** `delegate_control` with:

```json
{ "action": "approve", "run": "<run id>", "gate": "vault-access" }
```

Expect the run's row, which reads `Delegate fanout fanout answered: 3 children
answered` for the `G1` group, and the child finishing; the tool's own text is
`approve <run id>: <status>`. A second approve of the same gate is refused.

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

Expect `steer <run id>: <status>`. End the turn; the settle notice starts the
next one when the child answers. Start another long run.
Call `{ "action": "stop", "run": "<run id>" }` and expect
`stop <run id>: stopped`.
Resume it with `{ "action": "resume", "run": "<run id>" }`. Expect the same
run id and a settled status, not a new run. Resume an answered run. Expect a
refusal that names its status.

**`G7` — the resume budget.** Launch a scout that reads one file, with
`"maxTurns": 1`. Expect `Run <run id> failed: turn_limit · turns 1. Resume it
with delegate_control and a larger maxTurns, or split the task.` Resume it with
`{ "action": "resume", "run": "<run id>", "maxTurns": 5 }`. Expect the same run
id, a settled status, and `· turns 5` on its run line. Resume again with
`"maxTurns": 5` and expect a refusal naming `maxTurns 5`.

**`G8` — the settle notice.** Launch a detached builder; the deadline does not
apply:

```json
{
  "request": {
    "kind": "single",
    "agent": "builder",
    "task": "run the shell command sleep 15, then reply with late",
    "execution": "detached"
  }
}
```

Expect `Run <run id> is running.` or `Run <run id> is queued.` at once, with no
long block, and `· detached` at the end of the run line in `delegate_status`.
End the turn. Expect one settle message naming the run and `answered`, and a new
turn that starts without a user prompt. Expect that turn to read the run with
`delegate_status`, report the answer and end.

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
`running` and one `queued`. `/delegates:list` shows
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
`Configured but not connected: <names>.` `M6` shows the disabled form. `M7`
shows the failing form.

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
[2.4](#24-the-skill). Then `/quit` and start the session again with
`--continue`. Launch `skilled` with the task
`quote the available-skills block of your instructions verbatim`. Expect
`<name>release-notes</name>`, its description and the `SKILL.md` path. Expect
the line `Use the read tool to load a skill's file`. Ask the child to read that
path and follow it. Expect it to quote the body.

**`S3` — a non-invokable skill stays out of the prompt.** Add
`disable-model-invocation: true` to the frontmatter. Restart the session and
launch `skilled` again. Expect no `available-skills` block. Ask the child to
read the file. Expect it to succeed, because the body is still on disk.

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
answer with the truncation notice. Expect `mcp.output_saved` in
`<sessionDir>/delegates.log`. Expect a file under `<sessionDir>/mcp/` holding
25600 characters.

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
and b 3, and report both results`. Expect `echo:hello`. Expect the model to
report that `add` is not available. No `mcp__demo__add` call appears in the
transcript.

**`M6` — a project override disables the server.** With a global `demo` entry,
create `/tmp/pi-delegates-test/repo/.pi/mcp.json`:

```json
{ "mcpServers": { "demo": { "enabled": false } } }
```

Restart and accept the project-trust prompt. Expect no aggregated warning. A
disabled server is configuration, not a failure. Launching `mcp-scout` fails with
`ToolkitUnresolved`, which names `demo` as configured but not connected. The log
holds no `mcp.connect_failed` line. Then set `"enabled": true` in the project
file and restart. The global `command` still works, which proves the override
kept it.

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
the working `demo` entry and restart. Launch `mcp-scout`. Ask it to call the
demo server's `echo` tool from a codemode script, with text `hello`, and return
the text. Expect `echo:hello`. The child selects `codemode` because a
codemode-exposed MCP tool is selected. The script calls the tool by the name the
codemode section shows.

## 11. Late revocation (`R`)

**`R1` — `pi-subagents` blocks the start.** In the scratch project, install it
locally. Then start Pi **without `-ne`** and with **`--session <id>`** on the
same session store. Use the id of the session that launched the runs, not
`--continue`. `--continue` picks the newest session file in the store, which in
a shared store can be another session.

```bash
cd /tmp/pi-delegates-test/repo
pi install npm:pi-subagents --local
pi --session-dir /tmp/pi-delegates-test/sessions --session <id> \
  -e /tmp/pi-delegates-test/pi-delegates-local \
  --skill <checkout>/packages/delegates/skills/pi-delegates
```

Expect one error notice. It starts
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

**`N2` — the store paths.** Each session keeps its control plane beside its
session file, and one store per run below it:

```bash
ls /tmp/pi-delegates-test/sessions/*/delegates-control.sqlite
ls /tmp/pi-delegates-test/sessions/*/runs/
find /tmp/pi-delegates-test/sessions -name 'delegates-*.sqlite'
```

The first command names one `delegates-control.sqlite` per session the checks
opened. The third names those files and no other: a session's own store
`delegates-<session id>.sqlite` is not written by this version. A refused session
reads the plane read-only. No shipped command opens a store for writing.

**`N3` — the control plane and the per-run stores.** With the `C3` and `F1` runs
behind you, list one run's files and read the plane with a read-only eye:

```bash
ls /tmp/pi-delegates-test/sessions/*/runs/
ls /tmp/pi-delegates-test/sessions/*/runs/*.lock
```

Expect one `<run id>.sqlite` per run that has a child, one `<run id>.sqlite.lock`
beside the stores of the children that are alive right now, and no second writer
for either: the supervisor holds `delegates-control.sqlite` and each child holds
its own store. After `/quit`, the lock files of reaped children are gone and
every store is still there. Restart with `--continue` and `/delegates:list`
shows the same runs with no child alive, because every row is read from the
control plane. One `child.reaped` line per reap is in the log, and one
`store.legacy` line appears only when a store from the version before this
change is in the session directory.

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

A launch is content-addressed by session and request. Repeating the same task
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
inquiry extension the model can answer in the same turn (`Q2`). Without it the
turn ends at the request, and the parent asks in plain text (`Q3`).

**`Q2` — answer with the `question` tool.** Let the model ask with its
`question` tool (the start block loads the inquiry extension) and choose
`staging`. Let it call `delegate_control` with
`{ "action": "answer", "run": "<run id>", "request": "<request id>", "answer": "staging" }`.
Expect `answer <run id>: <status>`. Expect `The user answered: staging` in the
child's transcript.

**`Q3` — answer without the `question` tool.** Turn the `question` tool off,
repeat `Q1`, and answer in plain text. Expect the same verb to work and the same
child result. The start block keeps the inquiry extension loaded, so the toggle
removes only that tool.

**`Q4` — the manual command.** With a request waiting, `/delegates:answer` with
no arguments lists the request, then asks for a label or free text. Answer.
Expect `answer <run id>: answered`. Repeat with
`/delegates:answer <run id> <request id> staging`. Expect the same result.

**`Q5` — a cancelled dialog declines.** Open `/delegates:answer`, pick a
request, and press escape. Expect `decline <run id>: cancelled`. Expect the
child to get an error that names `declined`, and no pending request in
`/delegates:list`. The run settles `denied`, not `answered`. The row reads
denied, the lane's answered count does not grow, and the wait text reads
`Run <run id> was denied: request <request id> was declined.`

**`Q6` — a second answer is refused.** Answer a request, then repeat the same
`delegate_control` call. Expect a refusal naming `answered` and no change.

**`Q7` — a reload does not repeat.** While a request waits, run `/reload`.
Expect no second warning. The session holds one `delegates.request-alert` entry
for the request. The record still reads `pending`, and the strip and
`/delegates:list` still name it. A reload closes the inspector, not the parked
child. A `/quit` leaves it pending too. The store survives. `delegate_control
stop` is the path that cancels. The record commits `cancelled` with reason
`stopped`, and the log gains one `request.cancelled` line. With the headless
default, the log holds one `request.pending` line with the run and request ids.
It carries no prompt text.

**`Q8` — the surfaces.** While a request waits, `/delegates:list` prints
`request <request id> pending for <run id>`. The inspector row ends with
`request <request id>`. Expanding the request shows the prompt, the labels and
the deadline on wrapped lines inside the box.

**`Q9` — the viewer is read-only.** From a refused session (see `R1`),
`/delegates:list` prints the pending request and posts no message.

**`Q10` — a late answer is refused as expired.** Leave a request unanswered past
its 24-hour deadline (a test build with a short deadline is enough). Then answer
it with `delegate_control` or `/delegates:answer`. Expect a refusal naming
`expired`. Expect the record committed `expired` with reason `deadline`, and no
answer in the child's transcript. Use a fresh task text. Otherwise the launch
returns the earlier run, and no new request appears.

## 15. The process boundary (`P`, `I`)

These two checks prove the supervisor and the child apart, without the model.

**`P1` — the probe.** From the checkout, with no Pi running:

```bash
cd <checkout>/packages/delegates && bun scripts/probe-child.ts
```

Expect these seven lines and exit code 0 (the refused second child also writes
`pi-delegates-child failed: BootFailed: lock held` to stderr, which may appear
beside `second=refused`):

```text
bound=<socket path in the temp session dir>
contract=1
lock=held
state=running cursor=<n> run=probe-run
control=applied id=1
second=refused pid=<a different pid>
reaped
```

`state=running cursor=<n>` is the child's running state folded into the control
plane with `n >= 1`; the script waits for the first published state and prints
the row it reads, which may already have advanced. This proves the socket, the
frame and the fold all worked. `lock=held` is
the lock file the child took before it opened its store. `control=applied` is a
`steer` the child acknowledged, and `second=refused` is a second process for the
same run refused by the lock, which is what one child per run means. `reaped` is
the sweep after the kill: no lock and no socket is left behind. A line missing
before `reaped` is a failure of the boundary that line names.

**`I1` — the idle reap.** Set a short heartbeat and idle window in
`~/.pi/agent/delegates.json` and restart:

```json
{ "process": { "heartbeatMs": 1000, "idleMs": 4000 } }
```

Launch a builder that runs `sleep 60`, with `launchWaitMs: 1000` so the launch
returns at once. Find the child's pid in its lock file and stop its heartbeats
without killing it:

```bash
cat /tmp/pi-delegates-test/sessions/*/runs/*.sqlite.lock
kill -STOP <the child's pid>
```

Wait about five seconds: three heartbeats are now missed. Expect one
`child.reaped` line in `<sessionDir>/delegates.log` whose `reason` is `idle`, and
no `run.failed` line. `delegate_status` with the run id still shows it `running`:
the reap exits the child and writes `reapReason: idle`, never a terminal state.
Then `delegate_status` or a `delegate_control resume` starts a new child from the
run's own store, and the run settles. Restore `delegates.json` afterwards.

**`P3` — a real child runs its task against a live provider.** The child task,
store record, log lines and `childRuntime: "bun"` path are scripted over real
children against the local chat-completions stub in `bun run test:node` (§16); no
scripted test calls a live provider's model. This check is the live-provider smoke:

1. Open Pi in a scratch directory with the extension alone and no model-side fakes:

   ```bash
   mkdir -p /tmp/pi-delegates-p3 && cd /tmp/pi-delegates-p3
   pi -ne -e <checkout>/packages/delegates/index.ts --session-dir /tmp/pi-delegates-p3/sessions
   ```

2. Ask it to launch a scout on a small read: `delegate_launch` with
   `agent: "scout"`, `task: "read <a file in this directory> and answer with its first line"`.
3. Expect the tool to return a run id and an answer, `delegate_status` to show
   `answered`, and `<sessionDir>/delegates.log` to hold `run.claimed`, `child.spawned`
   and no `child.boot_failed`. A run that stays `running` with no child, or a
   diagnostic that reads `The delegation runtime is not ready`, is the defect this
   check exists for.
4. The child's own store, `<sessionDir>/runs/<runId>.sqlite`, holds one task with
   `status: terminal` and an outcome that names the model's answer, not a fault.
5. Repeat steps 3-4 once with `{"process":{"childRuntime":"bun"}}` in the agent
   directory's `delegates.json` (`<agentDir>/delegates.json`, not the working
   directory's). The `child.spawned` line's `command` field must read `bun`,
   where a run under `inherit` names the host's own executable path. Same answer,
   same `answered` status, and no `child.crashed` line in
   `<sessionDir>/delegates.log`. Do not check this with `ps`: the child sets its
   process title to `pi-delegates-child`, which replaces the command line `ps`
   prints. Remove the setting afterwards.

**`P4` — resume and settle.** Resume is scripted in
`src/domain/orchestration/control.test.ts` (`resume continues a run stopped in
this session`) and `src/runtime/router.test.ts` (`the child is re-spawned from
the recorded store path when a resume is asked for`); a workflow script waiting
for a sibling's settle is scripted over real children in `bun run test:node`
(`a workflow script waits for a sibling's settle over real children`). For a
live-provider check, steps 1-2 of `P3` set the session up; stop a run, resume it
with `delegate_control`, and expect the same run id and a settled status, with
`control.resumed` in the log. After a supervisor restart, the re-spawned child
logs `run.rehydrated`. Settle delivery is recorded on the control plane's
`settles` row, not as a log line.

**`P2` — the scripted live checks.** The three checks above that need no model,
in one command:

```bash
cd <checkout>/packages/delegates && bun scripts/live-check.ts
```

It builds its own temp session and agent dirs, so it never edits your config.
Expect five lines and exit code 0:

```text
legacy=named once runs=0 stores=0
heartbeat=folded <first> stopped-at=failed
retention=pruned run=live-old answer=kept
codes=store.legacy,child.spawned,child.reaped,retention.kept,retention.pruned,retention.kept
live-check=ok
```

The first line is a pre-change store named once and resumed from zero times; the
second is a live child's heartbeat folded and never a trace row, stopping when its
stub-credential task fails (a child now runs its task, and a terminal state ends
the signal); the third is a closed run's store and lock gone while its answer stays
readable.

The idle reap over a real process is not in this script: a child lives only while
its task runs, so an idle child needs a real model call. `I1` above covers it.

**`P5` — the child's environment under `allowlist`.** Set the mode, then read the
environment a child really has:

1. Add `{"policy":{"env":"allowlist"}}` to `<agentDir>/delegates.json` and restart Pi.
2. Launch a `builder` with the task: "run `env | sort` with bash and paste the output".
3. Expect the ten kept names (`PATH`, `HOME`, `TMPDIR`, `SHELL`, `TERM`, `USER`,
   `LANG`, `LC_ALL`, `LC_CTYPE`, `TZ`) and the nine `PI_DELEGATES_*` values, and
   nothing else: no `*_KEY`, no `*_TOKEN`, no `AWS_*`, no `SSH_AUTH_SOCK`, no
   `HTTPS_PROXY`, no `NODE_OPTIONS`.
4. Launch the same task with `"inherit"` and confirm the same variables now appear,
   so the check reads a difference rather than an incomplete host environment.
5. Remove the setting. No provider loses its key to `allowlist`: the supervisor
   resolves the credential into the frame and the child's store answers for that
   provider only. What the mode can still cost a host is a proxy or CA variable
   its own SDK reads, so `inherit` stays the default until such a host opts in.
   See [OPERATIONS.md](./OPERATIONS.md#the-childs-environment).

## 16. The delegated access policy (`X`)

Five checks cover this section. `bun run check:policy` runs the tool path
against real files and the child's own log file. `bun run test` runs the
model-driven journey and the in-process proof of the model stub. `bun run
test:node` runs real spawned children against the local chat-completions stub
(`test-support/model-stub.ts`), with no provider call: the policy refusal cases,
a child whose store records the terminal answer under `inherit` and `bun`, and a
workflow script waiting for a sibling's settle.

**`X1` — a refused read.** `bun run check:policy` builds the child graph the
launcher builds and a real log file, then calls the guarded `read` on
`<agentDir>/auth.json`.

Expect: `read=refused`, with the script's own assertion that the refusal names the
agent directory's resolved `*.json` root and carries no file content. The same
script's `read-allowed=content` proves the refusal is the policy and not a broken
tool. Each step prints its own token: `read-at-prefix=refused`,
`read-symlink=refused`, `write=refused edit=refused`,
`env=refused env-variant=refused env-template=content`, `bash-allowed=ok`,
`bash-cat=refused`, and `policy-check=ok` at the end.

**`X2` — an allow opens a root the defaults deny.** `bun run test` runs
`src/domain/policy-journey.test.ts`, whose `an allow entry opens the root a deny
would refuse` denies `/**/*.json` and allows `/**/auth.json`.

Expect: the read answers with the file's contents. Drop the allow entry and
`X1`'s case refuses the same file: that is the two-line difference between a deny
and an allow. A config edit is the same mechanism
(`{"policy":{"paths":{"allow":["/tmp/denied-file"]}}}` in `delegates.json`), and
`config.test.ts` pins that a config entry extends the shipped list.

**`X3` — the OS boundary around `bash`.** `bun run check:policy` runs two bash
commands under the same deny roots: `cat <agentDir>/auth.json` and `echo
bash-allowed`. It prints `bash-cat=refused` and `bash-allowed=ok`.

Expect **no secret** in the first output: the child's `bash` tool is wrapped in
`sandbox-exec` on macOS and `bwrap` on Linux, and the resolved deny roots are
blocked there. The second command proves the sandbox still runs an ordinary
command. A host without the sandbox tool refuses bash with a blocked result
instead of running it unsandboxed; on Windows the script asserts that refusal.

**`X4` — the `.env` files.** `bun run check:policy` writes `pkg/.env`,
`pkg/.env.local` and `pkg/.env.example` in the session directory and reads all
three.

Expect `env=refused env-variant=refused env-template=content`: the any-depth
`/**/.env` root refuses the first, `/**/.env.*` refuses the second, and the
shipped `/**/.env.example` allow opens the third (D15, D34). The same pair is
pinned in `policy.test.ts` at depth two, where no file exists yet.

**`X5` — layer 3, scripted.** `bun run test` runs
`src/runtime/bash-sandbox.test.ts`: a real command under `sandbox-exec` (macOS)
refuses a denied file, honours an allowed path, runs an ordinary command and
keeps a write inside the denied root from reaching the host; on a Linux host
with `bwrap` the same two cases run under the real sandbox (otherwise they
return early, and `check:policy` still requires `bwrap` on Linux); a missing
sandbox tool refuses without running the command; `bwrapMasks` masks a denied
directory with tmpfs while leaving its allowed descendant for the restore bind,
and builds masks for a literal and a glob deny root; a fake `bwrap` proves the
Linux wrapper rebuilds its masks on every bash call, carries the new mask, and
binds a literal allow path back after masking an execute-only directory; an
unlistable directory no deny root can reach is left alone. The Linux-only mask
and wrapper tests skip Windows, where `bwrap` is unavailable. `bun run
check:policy` proves the same refusal end to end in the child graph (`X3`). On
Linux, `bwrap` requires the tool and user namespaces; a failed `bwrap` start
leaves the command unrun, masks cover the paths that exist when each bash call
starts and are rebuilt before every call, denied directories use tmpfs so a
write stays in the sandbox, and a directory the scan cannot list is masked whole
when a deny root can reach inside it. The scan runs in Effect in bounded batches;
the any-depth roots scan from the filesystem root, so a Linux bash call can wait
on it.

`bun run check:policy` prints one line per check and exits non-zero on the first
failure. Emptying the deny list fails on the first check, and dropping the
`/**/.env` pair from the defaults fails on `X4`'s own guard ("the shipped list
lost its pair"), so a green run is not vacuous.

### The spawned child

`bun run test:node` runs `src/child/integration.test.ts` under Node, where the
real-child cases are not skipped. The model-driven cases claim a child and drive
it through model turns against `test-support/model-stub.ts`, a local OpenAI
chat-completions endpoint the child reaches through the frame's `baseUrl`:

- **`auth.json` is refused and an ordinary file is read.** The model asks for
  `<agentDir>/auth.json` and then for an ordinary `notes.md` in the same run.
  Expect the refusal sentence and the matched `*.json` root in the second
  request's tool result, the ordinary file's contents in the third request, and
  one `policy.refused` line in `<sessionDir>/delegates.log`. The secret never
  appears in a request body, the log or the answer.
- **`@<agentDir>/auth.json` is refused.** The model asks for the `@` form. Expect
  the same refusal and no secret, which proves the policy resolves the path the
  tool opens (D41).
- **A spawned child runs its task and records the terminal answer.** The model
  answers `done`. Expect `run.claimed` and `child.spawned` in the log, no
  `child.boot_failed` or `child.crashed`, and the child store's task terminal
  with the answered outcome `done`. The same case with
  `{"process":{"childRuntime":"bun"}}` expects the `child.spawned` command to
  read `bun`.
- **A workflow script waits for a sibling's settle.** A `composer` runs a codemode
  script that launches a `scout`, waits for its settle and returns its answer.
  Expect both runs answered, the sibling's answer in its row, and four model
  turns through the stub.

`src/child/models.test.ts` proves the stub in process before the integration
cases use it: `childModels` sends the frame's key and model to the frame's
`baseUrl` and decodes the streamed reply.

The provider matrix for `allowlist` is answered by the model path instead of a live
run: the supervisor resolves the credential into the frame and the child's store
answers for that provider only (`src/child/models.ts`), which `models.test.ts`
pins. What remains is a provider SDK reading a proxy or CA variable of its own;
`inherit` is the escape for that host.

#### Recorded results

| Check                     | Command                                                                    | Result                                                                     |
| ------------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `X1`, `X3`, `X4`          | `bun run check:policy`                                                     | exit 0: 10 lines, `bash-allowed=ok`, `bash-cat=refused`, `policy-check=ok` |
| the script's negative     | an empty deny list, same command                                           | exit 1: `read ... was not refused`                                         |
| the script's negative     | the `/**/.env` pair dropped, same command                                  | exit 1: `the shipped list lost its pair`                                   |
| `X1`, `X2`, `X3` (model)  | `bun run test` (`src/domain/policy-journey.test.ts`)                       | 4 passed                                                                   |
| the whole gate            | `bun run check:full`                                                       | exit 0: 200 files, 2514 tests; `test:node` 9 passed; `check:policy` ok     |
| the build                 | `bun run build`                                                            | exit 0, every package typecheck 0                                          |
| the real-child gate       | `bun run test:node`                                                        | 9 passed (Node v26.15.0)                                                   |
| the spawned-child refusal | `bun run test:node` (the two refusal cases)                                | both refused, secret absent from requests, log and answer                  |
| the child task and store  | `bun run test:node` (P3 cases)                                             | answered `done`, terminal task, `bun` runtime logs `command: "bun"`        |
| the workflow settle       | `bun run test:node` (P4 workflow case)                                     | parent and sibling answered, four model turns                              |
| the allowlist boot        | `bun run test:node` (`a real child boots under the environment allowlist`) | boots, locks and faults under `allowlist`                                  |
| the env allowlist         | `bun run test` (`src/runtime/spawner.test.ts`)                             | secret names absent, `PATH` and identity present                           |
| the provider matrix       | `bun run test` (`src/child/models.test.ts`)                                | the frame's key is the only credential the child resolves                  |
| `X5` (layer 3)            | `bun run test` (`src/runtime/bash-sandbox.test.ts`)                        | 9 passed: refusal, allow, per-call masks, unlistable dir, repeated glob    |

## Automated-only checks

These cases are proven by the suite, not by hand:

| Case                                                                                                                                                     | Test                                                                         |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| A storage failure logs `report.storage_failed` once and closes the runtime                                                                               | `src/runtime/session.test.ts`                                                |
| A stored toolkit name that no longer resolves is refused and written to `RunDoc.diagnostics`                                                             | `src/domain/orchestration/control.test.ts`                                   |
| The session view returns the newest 50 runs and counts the rest                                                                                          | `src/domain/view.test.ts`                                                    |
| A timeout leaves no armed timer; a gate wakes the wait                                                                                                   | `src/domain/orchestration/run-wait.test.ts`                                  |
| A request wait resolves on a commit, a spurious advance re-checks, the backstop catches a lost push                                                      | `src/domain/orchestration/run-wait.test.ts`                                  |
| An answer wakes the child, a second answer and an expired answer are refused, and `stop` cancels                                                         | `src/domain/orchestration/control.test.ts`                                   |
| `stop` cancels the parked request and writes one `request.cancelled` line                                                                                | `src/domain/orchestration/control.test.ts`                                   |
| A declined request settles the run denied, names the request, and leaves the lane answered count                                                         | `src/domain/orchestration/control.test.ts`                                   |
| A resume raises the reused child's turn limit and keeps the conversation                                                                                 | `src/extension/tools.test.ts`                                                |
| A resume at the ceiling is refused naming the ceiling; a resume without a budget writes nothing to the child                                             | `src/domain/orchestration/control.test.ts`                                   |
| The answer command declines only when the answer dialog is cancelled                                                                                     | `src/extension/commands.test.ts`                                             |
| The picker hides free text when the request forbids it, and a failed direct answer logs one line                                                         | `src/extension/commands.test.ts`                                             |
| A pending request past its deadline expires; the sweep retires old records, drops stray rows and counts one                                              | `src/domain/orchestration/requests.test.ts`                                  |
| A request with no options must allow free text, or the tool refuses it                                                                                   | `src/domain/orchestration/requests.test.ts`                                  |
| An aborted parked call cancels the record once and writes one `request.cancelled` line                                                                   | `src/domain/orchestration/requests.test.ts`                                  |
| A reload announces nothing twice; the log-only host writes one id-only line                                                                              | `src/extension/request-alerts.test.ts`                                       |
| A headless mode writes the id-only line; `tui` and `rpc` use the toast host                                                                              | `src/extension/request-alerts.test.ts`                                       |
| A request index commit republishes the snapshot with the pending request                                                                                 | `src/presentation/inspector.test.ts`                                         |
| A request committed after the inspector attached reaches it without a restart (missing attachments retry)                                                | `src/presentation/inspector.test.ts`                                         |
| The inspector and the overlay name a pending request, and an expired one leaves them                                                                     | `src/presentation/snapshot.test.ts`, `src/presentation/overlay.test.ts`      |
| The request expansion wraps the prompt, labels and deadline to the box                                                                                   | `src/presentation/wording.test.ts`                                           |
| A decided request leaves the fanout child row                                                                                                            | `src/presentation/snapshot.test.ts`                                          |
| The `failFast` policy aborts the other children                                                                                                          | `src/domain/orchestration/fanout.test.ts`                                    |
| Every inspector string is exact, including the queued count and a gate's child count                                                                     | `src/presentation/wording.test.ts`                                           |
| The timer adapter fires at the delay and `clearTimeout` cancels it                                                                                       | `src/runtime/clock.test.ts`                                                  |
| A registered definition overrides its preset and a new name joins the catalogue                                                                          | `src/domain/definitions.test.ts`                                             |
| A version 1 toolkit document opens as version 2 with no skills                                                                                           | `src/domain/skills.test.ts`                                                  |
| A child's prompt lists only its declared skills, and a dropped skill joins the missing list                                                              | `src/domain/skills.test.ts`                                                  |
| A script over 64 KiB is refused before a run exists                                                                                                      | `src/domain/orchestration/workflow.test.ts`                                  |
| A restart mid-script reattaches without duplicating or re-claiming children                                                                              | `src/domain/orchestration/workflow.test.ts`                                  |
| A script cannot stop or steer its own run                                                                                                                | `src/domain/orchestration/workflow.test.ts`                                  |
| A connect timeout, a dropped connection and a bounded result are one line and one file                                                                   | `src/runtime/mcp.test.ts`                                                    |
| A viewer builds no MCP layer and reports no MCP name missing                                                                                             | `src/runtime/mcp.test.ts`                                                    |
| A conflict that appears mid-session withdraws the tools and closes the runtime                                                                           | `src/extension/entry.test.ts`                                                |
| A conflict that registers after the start is refused before the first turn                                                                               | `src/extension/entry.test.ts`                                                |
| A refused `/delegates` reads the store read-only                                                                                                         | `src/extension/commands.test.ts`                                             |
| The child entry loads under the jiti version Pi ships, with no spawn                                                                                     | `src/child/loader.test.ts`                                                   |
| The delivery path over real processes: legacy line, expiry sweep, group resume, a claim that boots a real child whose task runs, retention, quiet reopen | `src/child/integration.test.ts`                                              |
| A child's task reads the session it was built with, and a fault reaches the plane as a terminal state with its own text                                  | `src/child/run.test.ts`, `src/child/graph.test.ts`, `src/child/feed.test.ts` |
| The supervisor opens no run store and installs no run task                                                                                               | `src/cutover.test.ts`                                                        |
| A pre-change `delegates-<sessionId>.sqlite` is named once, left byte-identical and resumes nothing                                                       | `src/cutover.test.ts`                                                        |
| Every payload member refuses a foreign generation token as a value and writes no row                                                                     | `src/cutover.test.ts`                                                        |
| The platform package is a runtime dependency, jiti is pinned to the host's version, every declared path exists                                           | `src/package-manifest.test.ts`                                               |
| The operations guide names the control plane, the per-run stores, the codes and the cold-start median                                                    | `src/docs-contract.test.ts`                                                  |
| The idle watch reaps a silent child and leaves its row running                                                                                           | `src/runtime/children.test.ts`                                               |
| The start sweep reclaims a dead writer's lock and kills an orphan the table does not hold                                                                | `src/runtime/children.test.ts`                                               |
| A retention pass keeps a store a live lock, an open window or an undelivered row still needs                                                             | `src/runtime/retention.test.ts`                                              |
| A real child boots over a real socket inside the cold-start budget                                                                                       | `src/child/integration.test.ts`                                              |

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
this package. The read-only runtime behind a refused `/delegates` is covered by
the table above.

## Test harness

The suite runs with `isolate: false`, from `baseTestConfig` in
`packages/test-kit/src/vitest-config.ts`. One worker process runs one file after
another, so every test file must leave no state behind.
`src/harness-policy.test.ts` asserts the setting. `@effect/vitest` closes each
file's layer when the file ends. That close is why a test opens its resources
through a layer and not by hand.

`test-support/layer-kit.ts` holds the shared pieces. `PlatformServicesLayer` is
`Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)`, and `MergePlatformLayer(layer)`
merges a file's own layer with `PlatformServicesLayer`. Two ways to use them:

- `test-support/platform.ts` gives promise helpers over its own `ManagedRuntime`,
  built from `MergePlatformLayer(Layer.empty)`: `makeTempDir`, `makeDir`, `writeText`,
  `readText`, `readDir`, `dirEntries`, `removePath`, `existsPath`, `symlinkTo`,
  `join`, `chmodPath`, `modeOf`, `relativePath`, `realPath`, `runFileSystem`,
  `fileSystemService`. Files under `src` import them. The helpers reuse
  `PlatformServicesLayer`, not a file's runtime instance. They suit a test whose
  assertions are plain `async` functions.
- `it.layer(MergePlatformLayer(TestLayer()))` runs a file's Effect tests against one build.
  `it.layer(MergePlatformLayer(TestLayer()), { buildPerTest: true })` gives every test its
  own build. Two files hoist a layer this way:
  `src/presentation/repaint.test.ts` and `src/goldens.test.ts`. Both still inline
  `Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)` instead of calling
  `PlatformServicesLayer`.

**The `buildPerTest` rule.** Per-test is the default, not the exception. A file
that constructs fresh state per test (`MemoryStorage`, a sqlite store, a temp
directory) passes `buildPerTest: true`. Hoist a layer to suite scope only when
the layer builds no mutable state, as `src/goldens.test.ts` does.

**The real-child tests.** `src/child/integration.test.ts` spawns real children
over a real socket, asserting the first folded state, the cold-start budget
against `process.spawnTimeoutMs`, the model-driven policy refusals and task/workflow
cases. They skip themselves when the pool runs under Bun or on Windows:
`it.skipIf(process.versions.bun !== undefined || process.platform === "win32")`.
The Vitest forks pool runs it under Node here, so it is not skipped in this
checkout; `node node_modules/vitest/vitest.mjs run src/child/integration.test.ts`
runs it on its own when a Bun-driven run would skip it. The suite's other
process tests are local commands: `src/runtime/bash-sandbox.test.ts` starts
sandboxed shells and fake `bwrap` scripts, and `src/runtime/spawner.test.ts` runs
a short-lived Node probe for the allowlist. The child's parts are otherwise
proven through `ChildLink` and `ChildGraphBuilder` doubles.

**The Windows named-pipe limit.** On Windows the endpoint is a named pipe, not a
socket file. A named pipe has a bounded name length, no directory entry and no
unlink, so the start sweep has nothing to remove there and the derived path must
stay short. `src/transport/endpoint.test.ts` pins both address forms without
booting anything, but the bind, the sweep and the integration test all run on the
unix path, and the integration test skips Windows by name. The automated suite
therefore does not claim the Windows path: `P1`, `I1` and the rest of this
checklist run it by hand, and the plan's Final Verification holds the manual
Windows result.

No test file under `src` imports a `node:` module. `src/test-hygiene.test.ts`
enforces four rules over `src`, with an empty allow list:

- No test file imports `node:`.
- No file outside `src/layers.ts` calls `Layer.build(`.
- No file outside `src/layers.ts` calls `.layer(`.
- No file builds a `runtime: () =>` provider.

The files that keep a `node:` import (`src/runtime/bridge.ts`,
`src/runtime/session.ts`, `src/runtime/mcp.ts`, `src/runtime/log.ts`,
`src/runtime/config.ts`, `src/runtime/bash-sandbox.ts`,
`src/extension/version.ts`, `src/extension/shortcut.ts`,
`src/extension/commands.ts`, `src/extension/entry.ts`,
`src/extension/inspector-command.ts`) are shipped code.
`src/runtime/log.ts` imports `node:fs` for `fileLogSink`, which appends one JSON
line per write.

Two paths outside `src` keep a `node:` import, and the guard exempts both by
pattern (`scripts/**`, `test-support/fixtures/**`):

- `scripts/manual/repo/mcp-server.mjs` and `mcp-http-server.mjs`, which are
  standalone Node scripts.
- `test-support/fixtures/hygiene/node-import.fixture.ts`, the guard's own bad
  example.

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
