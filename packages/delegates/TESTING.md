# Testing pi-delegates in a new session

This checklist runs a local checkout without publishing the package. Run the
commands from the repository root unless a step says otherwise.

## Prerequisites

- Pi `1.6.0` on `PATH`.
- Node `22.19.0` or newer.
- Dependencies installed. Run `bun install` at the repository root.
- A model and login already configured in `~/.pi/agent`. This checklist keeps
  that configuration and redirects only the session store.

## Isolate the session

Create a scratch working directory and a separate session store:

```bash
mkdir -p /tmp/pi-delegates-test/repo /tmp/pi-delegates-test/sessions
cd /tmp/pi-delegates-test/repo
git init
```

`git init` gives the child tools a repository to read. It is optional for the
status checks. Add files for the read checks:

```bash
printf 'hello\n' > /tmp/pi-delegates-test/repo/note.txt
printf 'alpha\n' > /tmp/pi-delegates-test/repo/alpha.txt
printf 'beta\n' > /tmp/pi-delegates-test/repo/beta.txt
```

Start Pi with the checkout as the only extension:

```bash
pi -ne --session-dir /tmp/pi-delegates-test/sessions \
  -e <checkout>/packages/delegates \
  --skill <checkout>/packages/delegates/skills/pi-delegates
```

- `-e` loads the package for this run. It writes nothing to settings.
- `--skill` loads the shipped skill. `-e` loads the extension only, so the
  skill needs its own flag in this run.
- `-ne` disables other extensions, so a globally installed pi-delegates cannot
  load twice.
- `--session-dir` keeps the test sessions out of your normal store.

Use the absolute path to your checkout. If Pi does not read the package
manifest, load the extension file directly:

```bash
pi -ne --session-dir /tmp/pi-delegates-test/sessions \
  -e <checkout>/packages/delegates/index.ts \
  --skill <checkout>/packages/delegates/skills/pi-delegates
```

The coexistence guard reads the loaded tools and extension commands on the first
session start, not the configured package list or skill/prompt commands. With
`-ne`, `pi-subagents` is not loaded as an extension, so it does not block. An
enabled `pi-subagents` extension blocks the session; remove it, or keep it
installed and start with `-ne`.

The [guard check](#guard-checks) installs it locally, in the scratch project,
so you do not need the global install to test the refusal.

## New-session checks

Run these inside the session you started. `scout` and `reviewer` have only
`read`, so name every file they must read. `builder` has `bash` and the write
tools.

1. Run `/delegates`. Expect `scout`, `builder` and `reviewer`, each with
   `gates: none`, and no runs.
2. Ask the model to call `delegate_status` with `{}`. Expect
   `No delegation runs in this session.`
3. Ask the model to call `delegate_launch` with:

   ```json
   {
     "request": {
       "kind": "single",
       "agent": "scout",
       "task": "read alpha.txt and reply with its only line"
     }
   }
   ```

   Expect an answer and one run row.

4. Run `/delegates` again. Expect the run with status `answered`.
5. Ask the model to call `delegate_status` with `{ "run": "<run id>" }`. Expect
   the same run and its child.
6. Run `/skill:pi-delegates`. Expect the when-to-delegate rules and the launch
   shapes.
7. Ask the model to launch a scout that reads `note.txt`, for example
   `{"request":{"kind":"single","agent":"scout","task":"read note.txt and reply with its only line"}}`.
   Expect `hello`. A reply that says `No execution environment is configured`
   means the runtime dropped its `env` option, and every read, write and bash
   call inside a delegate would fail.

## Launch shape checks

### Fanout

1. Call `delegate_launch` with two children in one lane:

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

2. Call `delegate_status` with `{ "run": "<run id>" }`. Expect the row
   `<run id> fanout answered · 2 children` and one `child` line per child.
3. Run `/delegates`. Expect the lane line
   `audit: running 0, queued 0, answered 2` after the run rows.

The `failFast` policy is covered by `fanout.test.ts`. It needs a child that
fails before the others finish, which is hard to force by hand.

### Review

1. Call `delegate_launch` with two reviewers:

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

2. Call `delegate_status` with `{ "run": "<run id>" }`. Expect
   `review <run id> <aggregate>` and one `reviewer` line per reviewer, with its
   disposition and note.

## Control checks

These need a run that is still working when the launch returns. Put a short
wait in `~/.pi/agent/delegates.json` before starting the session, and restore
the file afterwards:

```json
{ "defaults": { "launchWaitMs": 1000 } }
```

1. Launch a `builder` with a long task, for example "run `sleep 20`, then
   report the files in the current directory". Expect `running` and a run id.
2. Steer it:

   ```json
   {
     "action": "steer",
     "run": "<run id>",
     "message": "stop the command and answer with what you have"
   }
   ```

   Expect `steer <run id>: <status>`. Poll `delegate_status` with
   `{ "run": "<run id>" }` until it is `answered`.

3. Start another long run, then stop it:

   ```json
   { "action": "stop", "run": "<run id>" }
   ```

   Expect `<run id> stopped`.

4. Resume it with `{ "action": "resume", "run": "<run id>" }`. Expect the same
   run id and a settled status, not a new run.
5. Resume an answered run. Expect a refusal that names its status.
6. Remove `~/.pi/agent/delegates.json`, or restore its previous content.

## Status checks

Run these with a gate still parked and one answered run in the session. Do the
[gate fixture](#gate-fixture) up to the parked run, and do not approve it yet.

1. Call `delegate_status` with `{}`. Expect the parked run first, then the
   answered run, then the lane lines. The parked row contains
   `waiting on gate deploy`. There is no separate `gates:` line.
2. Call `delegate_status` with `{ "run": "<parked run id>" }`. Expect no lane
   line such as `default: running 0, ...`.
3. With more than 50 runs in the session, the last line reads
   `<n> older runs not shown.`, and `delegate_status` with `{ "run": "<old id>" }`
   still reads a run the session view left out. Creating 51 runs by hand is
   slow; `view.test.ts` covers this case.

## Restart checks

1. Run `/quit`.
2. Start Pi again in the same directory and session store:

```bash
pi -ne --session-dir /tmp/pi-delegates-test/sessions --continue \
  -e <checkout>/packages/delegates \
  --skill <checkout>/packages/delegates/skills/pi-delegates
```

3. Run `/delegates`. Expect the previous run.
4. Ask the model to call `delegate_status` with `{}`. Expect the previous run,
   not an empty list.

Find the store with:

```bash
find /tmp/pi-delegates-test/sessions -name 'delegates-*.sqlite'
```

The file sits beside the session that owns it. `openReadOnlyRuntime` can open
it read-only, but no shipped command does.

## Gate fixture

For a one-file gated fanout without a local package, see
[examples/README.md](./examples/README.md). The steps below use the published
recipe.

Follow "Register an agent with a gate" in `README.md`. The code below installs
the checkout as the local package's dependency:

```bash
cd /tmp/pi-delegates-test/pi-delegates-local
npm install <checkout>/packages/delegates
```

Start Pi with the local package only. Do not also load the checkout, or the
tools register twice:

```bash
pi -ne --session-dir /tmp/pi-delegates-test/sessions \
  -e /tmp/pi-delegates-test/pi-delegates-local
```

Call `delegate_launch` for `deployer` with a task that runs a `deploy` command.
Expect `waiting` and the gate name. Run `/delegates` and expect
`gate deploy pending for <run id>`. Approve with `delegate_control`, then expect
the run to settle.

## Admission check

1. Before starting the session, set a tight cap in
   `~/.pi/agent/delegates.json`:

   ```json
   { "caps": { "laneCap": 1, "sessionCeiling": 2 } }
   ```

2. Launch a fanout of two slow tasks in lane `audit`, with a short
   `launchWaitMs`. Expect the launch to return a run id.
3. Call `delegate_status` with `{ "run": "<run id>" }`. Expect one child
   `running` and one `queued`. Run `/delegates` and expect
   `audit: running 1, queued 1, answered 0`.
4. Wait. The queued child starts when the first one ends, and both answer.
5. Restore `~/.pi/agent/delegates.json`.

## Toolkit resolution checks

1. **An inline definition cannot widen tools.** With the `deployer` from the
   gate fixture registered (tools `read`, `bash`), call `delegate_launch` with
   an inline definition that adds `write`:

   ```json
   {
     "request": {
       "kind": "single",
       "agent": "deployer",
       "task": "deploy the service",
       "definition": {
         "name": "deployer",
         "role": "narrowed",
         "prompt": { "role": "narrowed" },
         "tools": ["read", "bash", "write"]
       }
     }
   }
   ```

   Expect a refusal that names `write` and says the inline tools exceed the
   registered set. No run appears in `/delegates`.

2. **A missing name fails before any run.** Register a definition whose
   `extensions` names an extension this package does not install, for example
   `["missing-extension"]`, then launch it. Expect an error that names
   `missing-extension`, and no new run in `/delegates`.
3. A _stored_ name that stops resolving later (the `steer`/`resume` refusal
   that writes `RunDoc.diagnostics`) needs a hand-edited store or an upgrade
   that drops an extension. `control.test.ts` covers it.

## Failure-log checks

The log is at `<sessionDir>/delegates.log`, one JSON object per line. Each line
has a stable `code` and a `detail` a person reads. Nothing parses `detail`.

1. **A config diagnostic.** Put `{` in `~/.pi/agent/delegates.json`, start a
   session with the checkout, then read the session log. Expect one `warn`
   line with `"code":"config.invalid_json"` and the file path in `detail`.
   Remove the bad file afterwards.
2. **A failing run.** Launch an agent against a model that fails. Expect one
   `report.<kind>` line with the `taskId`. The line holds no task text.
3. **A cancelled launch.** Cancel a running launch in the TUI. Expect one
   `wait.aborted` line, and a run that ends `stopped`.
4. **A missing host model.** Launch from a session with no model selected and
   a definition that sets none. Expect `launch.host_model_missing` and no new
   run in `/delegates`.

## Guard checks

- **Version guard.** Start Pi against a host that resolves a different
  `@earendil-works/pi-ai` version than pi-durable pins. Expect a load failure
  that names both versions. Do not change the checkout to force this.
- **pi-subagents.** In a throwaway project with `--local`, install
  `npm:pi-subagents`, then start Pi with the checkout **without `-ne`**. Expect
  a startup extension error that names `pi remove npm:pi-subagents`, and no
  delegation tool. Remove it with `pi remove npm:pi-subagents --local`. Then
  start the checkout with `-ne`; expect the session to load, because the
  installed package contributes no loaded tool or command.
- **Coexistence timing.** The refusal arrives on the first session start, not
  while the module loads. The version guard still refuses at load.

## Automated-only checks

These cases are proven by the suite, not by hand:

| Case                                                                                              | Test                                        |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| A storage failure logs `report.storage_failed` once and closes the runtime                        | `src/runtime/session.test.ts`               |
| A stored toolkit name that no longer resolves is refused and written to `RunDoc.diagnostics` once | `src/domain/orchestration/control.test.ts`  |
| The session view returns the newest 50 runs and counts the rest                                   | `src/domain/view.test.ts`                   |
| A timeout leaves no armed timer; a gate ends the poll                                             | `src/domain/orchestration/run-wait.test.ts` |
| The `failFast` policy aborts the other children                                                   | `src/domain/orchestration/fanout.test.ts`   |

## Cleanup

Run `/quit`, then:

```bash
rm -rf /tmp/pi-delegates-test
```

The checklist adds nothing to `~/.pi/agent/settings.json`, so no `pi remove`
step is needed.
