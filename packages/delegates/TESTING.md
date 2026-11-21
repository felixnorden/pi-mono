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
status checks.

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

## New-session checks

Run these inside the session you started.

1. Run `/delegates`. Expect `scout`, `builder` and `reviewer`, each with
   `gates: none`, and no runs.
2. Ask the model to call `delegate_status` with `{}`. Expect empty `runs`,
   `lanes`, `gates` and `reviews`.
3. Ask the model to call `delegate_launch` with:

   ```json
   { "request": { "kind": "single", "agent": "scout", "task": "list the top-level directories" } }
   ```

   Expect an answer and one run row.

4. Run `/delegates` again. Expect the run with status `answered`.
5. Ask the model to call `delegate_status` with `{ "run": "<run id>" }`. Expect
   the same run and its child.
6. Run `/skill:pi-delegates`. Expect the when-to-delegate rules and the launch
   shapes.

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

## Guard checks

- **Version guard.** Start Pi against a host that resolves a different
  `@earendil-works/pi-ai` version than pi-durable pins. Expect a load failure
  that names both versions. Do not change the checkout to force this.
- **pi-subagents.** In a throwaway project with `--local`, install
  `npm:pi-subagents`, then start Pi with the checkout. Expect the refusal
  message that names `pi remove npm:pi-subagents`.

## Cleanup

Run `/quit`, then:

```bash
rm -rf /tmp/pi-delegates-test
```

The checklist adds nothing to `~/.pi/agent/settings.json`, so no `pi remove`
step is needed.
