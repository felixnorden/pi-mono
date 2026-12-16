# Operating pi-delegates

This page holds runtime details for operators. For install, configuration and
agent definitions, see [README.md](./README.md).

A session is now two kinds of process. A **supervisor** owns the session's
control plane, the one socket and every decision; **one child process per run**
owns that run's own store, its repository, its MCP connections and its
execution. Nothing in this page needs a running child to read a run: the answer
is in the control plane.

## Failure log

The package writes `<sessionDir>/delegates.log`, one JSON object per line. It
records harness reports, config diagnostics, unverified version notes, swallowed
tool and command errors, a launch with no host model, a control refusal for a
stale toolkit name, every wait outcome other than `settled`, every scheduled
durable retry, every failed run, every settle notice, and the process boundary's
own facts: a child the supervisor started, reaped or failed to hand over, a lock
it reclaimed, an orphan it killed, a fold that could not reach its predecessor, a
control the child never acknowledged, a host callback that threw, and a store
written before this change.

Nothing rotates the file. A session writes short lines, so it stays small. A log
that reaches 5 MB is a roadmap item, not a current behaviour.

The supervisor's process writes almost every line. A child writes its own boot and
death lines to the same file, and one `policy.refused` line for a call the path
policy refused; its other records travel as `log` records over the one socket and
are folded into the run's trace rows in the control plane.

### Fields

Each entry has `ts`, `level`, `code` and primitive fields. `level` is `debug`,
`info`, `warn` or `error`.

`code` is stable and dot-namespaced. The prefixes are:

- `report.<kind>` for a harness report.
- `config.<problem>` for a configuration diagnostic.
- `wait.<outcome>` for a launch wait that did not settle.
- `request.<kind>` for a request that is announced or aborted (`request.pending`, `request.cancelled`).
- `requests.<kind>` for the start-up prune (`requests.pruned`, `requests.prune_failed`).
- `inspector.*` for inspector observations, actions and notifications.
- `version.unverified`
- `command.viewer_failed`
- `command.answer_failed`
- `tool.not_ready`
- `launch.host_model_missing`
- `control.missing_names`
- `run.retry`, `run.failed`, `run.settled`, `run.claimed` and `run.rehydrated` for a
  run's lifecycle.
- `child.<event>` for the spawn table and the child's own boot: `child.spawned`,
  `child.exited`, `child.exited_before_boot`, `child.reaped`, `child.respawned`,
  `child.handshake_timeout`, `child.boot_failed` and `child.crashed`.
- `group.resumed` for a group the supervisor re-derived from its rows at open.
- `expiry.swept` for a pass that marked pending gates and requests expired.
- `lock.reclaimed`, `lock.held`, `socket.stale` and `orphan.reaped` for the lock
  files and the start sweep.
- `projection.gap` for a record whose fold could not reach its predecessor.
- `control.unacked` for a control the child did not acknowledge in time.
- `host.call_failed` for a host callback that threw.
- `retention.pruned`, `retention.path_mismatch` and `retention.kept` for the
  retention pass.
- `policy.refused` for a delegated call the path policy refused, or a nested launch
  that would have widened it.
- `store.legacy` for a store written before this change.
- `settle.notify_failed`, `retry.observer_failed` and `settle.scan_truncated`
  for the observers' own narrow failures.
- `settle.skipped` for a settle delivery the plane itself closed.
- `usage.report_failed` for a child-usage report that failed.

### Run lifecycle codes

- `run.retry` — `warn`: one warning per scheduled retry attempt, so a retried
  generation leaves as many lines as attempts were scheduled (durable's own
  retry). Fields: `runId`, `attempt`, `at`, `detail`.
- `run.failed` — `error`: exactly one line per failed run. Fields: `runId`,
  `reason`, the canonical 200-character `detail`, `retryable` (derived from the
  observed retry count) and `remedy` (`relaunch`, `narrow` or `fix_config`). A
  fanout or review group writes no second line: the failed child writes its own.
- `run.settled` — `info`: the headless settle notice, one line per coalesced
  batch. Fields: `runs`, `detail`.
- `run.bootstrap_refused` — `warn`: exactly one line per bootstrap this
  supervisor refused for lack of a plan, after the in-memory catalogue and the
  persisted row both came up empty. The child exits, so the line is the one place
  the reason is visible; the run row keeps its status. Fields: `runId`, `code`
  (always `no_plan`).
- `socket.mode_failed` — `warn`: one line when the bound unix socket could not be
  narrowed to its owner (`0600`). The socket works at the umask's mode; the line
  says the restriction is best effort. Fields: `path`. A Windows named pipe has no
  mode and writes no line.
- `run.rehydrated` — `info`: one line when a child's bootstrap finds no
  in-memory plan and the supervisor rebuilds it from the plan the claim
  persisted, so a restarted supervisor answers the frame. Fields: `runId`,
  `policyEnv` and `policyDenied` (the mode and the root count, never a path). The
  provider configuration is resolved fresh and never persisted with the plan.
- `run.claimed` — `info`: one line per claim. Fields: `runId`, `lane`,
  `definition`, `policyEnv` and `policyDenied`. The policy fields say which rules
  the run starts under, so "what is in force" is answerable from the log alone.
- `policy.refused` — `warn`: exactly one line per refused delegated call, and one
  per launch refused before a child was claimed. Fields: `runId` (the parent run
  for a widening refusal; absent when the definition's own root does not parse and
  no run exists yet), `tool` (`read`, `write`, `edit` or `launch`), `rule` (the
  matched entry, `..` for a traversal that does not resolve, `unresolved` when
  the call has no execution environment or its path has no ancestor to anchor on,
  or the config diagnostic detail when a policy diagnostic refuses the claim)
  and `reason` (`path`, `widen` or `invalid`). `reason: "invalid"` says the entry
  was never a path the policy could inspect. The line never carries the refused
  path's contents, and never the call's own argument either: the arguments already
  travelled to the provider.
- `settle.skipped` — `info`: one line per reason per delivery pass that closed
  settle rows instead of delivering them. `reason: "terminal_recipient"` means
  the recipient run was already terminal; `"projection_only"` means no child
  holds it, so the plane's row is the only record. Fields: `count`,
  `recipients` (comma-joined run ids) and `reason`. The plane is the backstop, so
  each row is marked delivered and the pass never repeats it.
- `settle.notify_failed` — `warn`: the host refused a settle message
  synchronously, so its rows stay pending for the next window, or the announced
  marker did not commit. The settle watcher retries a failed marker for at most
  three windows without repeating the notice; past that the row is left to the
  start scan. A marker a launch or a control result writes is best effort: it
  logs once and never fails that call. `pi.sendMessage` is fire-and-forget, so a
  later rejection is not visible here.
- `retry.observer_failed` — `warn`: the retry observer could not start; no retry
  is counted in that session.
- `settle.scan_truncated` — `info`: the start scan looked at the newest 200 run
  ids only, and `omitted` names how many it skipped.
- `usage.report_failed` — `warn`: the usage reporter could not start, scan, read
  a child ledger or commit its marker, or the host refused one record. A failed
  read or commit leaves the run for the next start; a refused record is logged
  once and skipped. Fields: `runId` when a run is known, plus `error` and
  `detail`.
- `retention.pruned` — `info`: exactly one line per prune pass that removed a
  closed run's store file, its trace rows, its run-to-store row, its launch-plan
  row and its lock file, so a pass over many runs is still one line. The pass runs when the
  supervisor opens and again after a run reaches terminal, debounced on the
  Effect Clock so a burst of terminals is one pass. `retention.windowMs` in
  `delegates.json` (`2592000000`, thirty days) is how long a closed run's store
  stays after its terminal fact, and the run's row keeps its rollup. Fields:
  `count`, `runIds` (comma-joined).
- `retention.path_mismatch` — `warn`: exactly one line per pass that kept a row
  whose recorded store path differs from the path its run identity derives. A
  damaged record cannot delete another run's store, so the row is kept with its
  files. Fields: `count`, `runIds` (comma-joined).
- `retention.kept` — `info`: one line per kept reason per pass, never one per
  row. `reason` names the guard that held: `not_terminal`, `no_store`,
  `window_open`, `in_spawn_table`, `settle_undelivered`, `control_undelivered`,
  `lock_held`, `lock_unreadable` or `remove_failed`. Fields: `reason`, `count`, `runIds`
  (comma-joined).

`detail` holds the error message, at most 200 characters. It is for a person to
read. No code path parses it or classifies state from it. A failure detail keeps
both ends — 120 characters from the head, then `...`, then the tail — because a
provider error leads with the status that matters.

An entry never holds the request, the task text, an answer, a prompt or a task's
command line.

### Process boundary codes

The supervisor writes most codes in this section. The child writes four of them to
the same file: `child.boot_failed` and `child.crashed`, which are its own failing
boot and death, and `lock.held` and `lock.reclaimed`, which its acquire of the run
store's lock writes at bootstrap. Those four leave a line a person can read after
the terminal has scrolled. No line carries a plan, a task, an answer or a
credential.

- `group.resumed` — `info`: one line per open group the supervisor re-derived at
  open, after the orphan sweep and the settle pass. Fields: `groupId`. The
  coordinator re-reads the plane and claims only the members its rows still call
  queued, so a restarted supervisor never claims a member twice.
- `child.spawned` — `info`: exactly one line per process this supervisor starts,
  a first spawn and a re-spawn alike. Fields: `runId`, `pid`, `command` (the
  executable the supervisor asked for: the host's own path under `inherit`, or the
  name `process.childRuntime` gave. It is the rendered command, not proof of what
  executed, so a PATH entry that resolves to a wrapper still logs the name asked
  for).
- `child.exited` — `info`: one line per process whose exit this supervisor
  observed while that run was still in the spawn table. A reap removes the row
  first, so a process this supervisor killed writes `child.reaped` and no
  `child.exited`. Fields: `runId`, `exitCode` (the exit code, and `-1` when the
  platform could not report one: a signalled process leaves none). The field is
  not named `code`: the sink writes the record's own `code` first, and a field of
  that name would replace the line's name.
- `child.exited_before_boot` — `warn`: one line per claimed run whose child exited
  before it published any state. The row is marked failed with diagnostic
  `child_exited`, so a boot failure never stays queued until a read or deadline.
  The same reaction a published terminal state gets then runs: a group member is
  failed through its coordinator, a waiting workflow parent gets a settle row and
  delivery pass, and the retention signal notes the run. Fields: `runId`,
  `exitCode`. A claim whose spawn call itself fails is marked failed with
  diagnostic `spawn_failed` beside `run.spawn_failed`.
- `child.boot_failed` — `error`: written by the child, one line per boot that
  stopped before a store opened. Fields: `detail`, one of `handshake refused`,
  `identity mismatch`, `lock held`, `lock failed` or the graph's own reason. The
  text is fixed, so no frame value or provider key can reach it.
- `child.crashed` — `error`: written by the child, one line per failure of its
  whole program after the boot, naming the cause; a boot failure writes this after
  `child.boot_failed`. Fields: `runId`, `detail` (for a tagged error, its own
  `detail` field, because the tag's message is empty). It is the last line a
  dying child writes. A line naming the same cause also goes to stderr, unbounded
  there where this `detail` stops at 200 characters; the log line is written first,
  so a broken stderr never costs the record.
- `child.reaped` — `info`: exactly one line per reap, and a reap is one kill of
  one process this supervisor holds. Fields: `runId`, `reason` (`park`, `settle`,
  `stop`, `close` or `idle`). `settle` is the reap a terminal state record
  prompts, so the lock file leaves with the child and the retention pass can
  prune the store. A reap of a run the table does not hold writes nothing, so a
  second stop of the same run adds no line.
- `child.respawned` — `warn`: exactly one line per claim this supervisor
  re-spawned because the run folded no state past `process.handshakeTimeoutMs`
  and the plane still showed it as claimed. Fields: `runId`.
- `child.handshake_timeout` — `error`: exactly one line per claim that failed the
  second look, because the re-spawned child never reported either. The run is
  failed with `handshake_timeout` in the same pass. Fields: `runId`, `detail`
  (always the text `handshake_timeout`).
- `lock.reclaimed` — `warn`: one line per lock file removed because the pid it
  names was dead: at the start sweep, in a spawn attempt that a stale lock would
  otherwise refuse, and in a child's own acquire of a lock a dead writer left.
  Fields: `path`, `pid`.
- `lock.held` — `warn`: one line per acquire a live lock refused, from a second
  process for the same run or from a file whose record cannot be read. Fields:
  `path`, `pid` (`0` for a file with no readable record).
- `socket.stale` — `warn`: one line per socket file removed at supervisor open
  because the pid in its name was dead. Fields: `path`, `pid`.
- `orphan.reaped` — `warn`: one line per live pid the spawn table did not hold,
  after the sweep killed it. A pid naming this process or `init` is skipped with
  no line. Fields: `path`, `runId`, `pid`.
- `projection.gap` — `warn`: one line per record whose fold still saw a missing
  predecessor after three attempts, so a batch of many records can write one line
  each. Fields: `runId`, `sequence`, `cursor`, `attempts` (always `3`). The gap
  is never skipped: one reconciliation read follows, the record stays unfolded,
  and the child's next publish carries it again.
- `expiry.swept` — `info`: one line per expiry pass that changed at least one
  row; a pass with nothing past its deadline writes none. The pass runs when the
  supervisor opens and after a run reaches terminal, and marks the `gates` and
  `requests` rows whose status is `pending`, whose deadline is above zero and not
  after the supervisor's clock, both in one transaction. Fields: `count`.
- `control.unacked` — `warn`: exactly one line per control the supervisor queued
  and the child did not apply inside `process.controlAckTimeoutMs` (10000 ms).
  Fields: `controlId`. The outbox row stays pending, so the child's next
  connection replays it after its applied cursor; the caller sees a refusal, not
  a lost message.
- `host.call_failed` — `warn`: one line per host callback that threw
  synchronously, so a broken notice sink cannot fail a run. Fields: `code` (which
  callback) and `detail` (the thrown text).
- `store.legacy` — `info`: exactly one line per supervisor open that found a
  store written before this change, at `<sessionDir>/delegates-<sessionId>.sqlite`.
  Fields: `path` (the old file) and `layout` (the control plane plus the per-run
  stores this version writes). Nothing reads the old file, nothing is migrated
  and nothing is deleted: a fresh control plane starts in its place.

### Guarantees

- A broken log path never fails a call. The write is dropped.
- A logger never throws.
- `detail` is display text, not machine-readable state.

## What a delegated child can reach

`policy` in `delegates.json` holds the policy layers this package applies to a
delegated child: a denylist of filesystem roots on the delegated tools, the mode
the child's environment is rendered in, and the operating-system boundary around
`bash`. The supervisor resolves the configured policy once when it builds its
graph, records the resolved pair in each claimed run's launch plan and in each
group's plan row, and hands it to the child in the bootstrap frame, so a file
inside the child can add no root and drop none.

### The shipped roots

`~` is the supervisor's home directory and `<agentDir>` is the Pi agent
directory. Both are resolved before the frame is built.

`policy.paths.deny` ships twenty-three roots:

- `~/.ssh/**`, `~/.aws/**`, `~/.kube/**`, `~/.gnupg/**` — private keys, cloud
  credentials, cluster credentials and the GPG home.
- `~/.netrc`, `~/.git-credentials`, `~/.npmrc`, `~/.pypirc` — stored logins.
- `~/.cargo/credentials.toml`, `~/.pgpass` — a registry token and a database login.
- `~/.config/gcloud/**`, `~/.azure/**` — the two cloud CLIs' credential stores.
- `~/.docker/config.json` — registry credentials.
- `~/.config/gh/**` — the GitHub CLI's token store.
- `/**/.env`, `/**/.env.*`, `/**/.envrc`, `/**/*.env` — environment files, their
  variants, direnv's file and the `prod.env` form at any depth.
- `/**/*.pem`, `/**/*.key` — certificates and private keys at any depth.
- `<agentDir>/*.json`, `<agentDir>/**/*.json`, `<agentDir>/sessions/**` — the agent
  directory's own credentials, a nested JSON file beneath it, and the session
  stores beside them.

`policy.paths.allow` ships three roots: `/**/.env.example`, `/**/.env.sample`
and `/**/.env.template`. A checked-in template cannot hold a secret, and
refusing it stops the first ordinary task a read-only child is asked to do.

A config entry extends its list and never replaces it, so the shipped roots stay
the whole protection. Any `allow` entry beats every deny root. A root must be
absolute: it starts with `/`, `~`, `<agentDir>` or a drive letter, and the `~` or
the token is followed by `/` or ends the root, because a relative root matches no
absolute path and would deny nothing. `~user/.ssh/**` and `<agentDir>x/*.json` are
refused by name for the same reason: their expansion would name a path no one
wrote.

### What the policy binds, and what it cannot

`read`, `write` and `edit` are inspected at their `path` argument. The tools
strip one leading `@` and fold Unicode spaces to a space before they open a path,
and the policy resolves the argument the same way, so `@~/.ssh/id_rsa` is refused
exactly as `~/.ssh/id_rsa` is. A refused call returns a blocked result that names
the matched root and tells the agent to ask for a narrower task; the file's
contents never reach the model.

A `bash` child is bound by the operating system: the child wraps its `bash` tool
in `sandbox-exec` on macOS and `bwrap` on Linux, and the resolved deny roots are
blocked in that sandbox, with an allow root still winning. When `sandbox-exec` or
`bwrap` is missing, `bash` refuses to run and returns a blocked result; it never
falls back to an unsandboxed shell.

The refused roots are still a list, not a workspace boundary: a shell can read
any path the list does not name. The OS boundary does not restrict the network,
so egress control is not part of this package; an MCP tool takes its own path
arguments and is outside the policy, as before. On Linux, `bwrap` rebuilds its
masks before each `bash` call over the paths that exist when that call starts; a
denied directory is masked with a fresh tmpfs, so a write inside it stays in the
sandbox; a denied file whose parent directory is not masked and which is created
after the scan, including while the call runs, is not masked.
An existing allowed path beneath a masked directory is bound back after the
mask, so allow still wins. The scan runs in Effect in bounded batches; the
any-depth roots scan from the filesystem root, so a bash call can wait on the
scan. A directory the scan cannot list is
masked whole when a deny root can match inside it; a literal allow path beneath
it is bound back, while a glob allow path under an unlistable directory cannot
be discovered and remains masked. The proc and dev mounts are fresh inside
`bwrap`, and the other roots are scanned.

### When a policy takes effect

The supervisor resolves the configured policy once when it builds its graph, and
a claim records that resolved pair in the run's launch plan. A group run records
the same pair in its own plan row, so a member still queued when the supervisor
restarts keeps that pair. The child reads
the frame's copy, never `delegates.json`, so editing that file mid-run widens
nothing. A config edit applies to new runs only: a run parked on a gate for a day
resumes under the rules it was claimed with. A plan row written before this field
existed resumes under the shipped list, resolved against the supervisor's agent
directory. A legacy group row without the record inherits the router's resolved
policy.

A registered definition may add deny roots, and may add an allow root to a launch
that starts from the host. A nested launch, from a child's `delegate_launch` or a
workflow script's sibling, inherits the parent's pair: its deny roots are the
parent's plus the definition's, and an allow the parent does not already hold is
refused before a child is claimed, with a `policy.refused` line whose `reason` is
`widen`. A user-written policy entry that does not parse refuses the claim by list
and index (`policy.paths.deny[0]`) and the supervisor keeps serving every other
surface.

`policy.env` names what the child's process inherits. `inherit` is the default
and hands over the host's whole environment; `allowlist` passes exactly the names
[The child's environment](#the-childs-environment) lists. The mode is part of the
claim, so a parked run keeps the one it started under.

`run.claimed` and `run.rehydrated` carry `policyEnv` and `policyDenied`: the mode
in force and the number of deny roots, never a path.

The path policy inspects `read`, `write` and `edit` and nothing else. The OS
sandbox binds `bash`; a tool an MCP server registers takes its own path
arguments and is outside both layers: the four coding tools are the whole surface.

## Store

A session keeps two kinds of store, and each file has exactly one writer:

- the **control plane**, `<sessionDir>/delegates-control.sqlite`, written by the
  supervisor alone;
- **one store per run**, `<sessionDir>/runs/<runId>.sqlite`, written by that
  run's own child process;
- **one lock file per run store**, `<sessionDir>/runs/<runId>.sqlite.lock`,
  written by the child before it opens the store.

The directory the stores live in is created `0700`: a store holds the prompt, the
answer and the tool output, and the supervisor narrows the one directory it owns.

Every file above can be opened **read-only at the storage level** by
[`openReadOnlyReader`](./src/runtime/session.ts), which runs no task, writes
nothing and starts no child. That is how a refused session's `/delegates` reads
the runs, and how a resume reads a run's own store before it acts.

A settle row names the run that **launched** the settled run: a workflow's scripted
wait parks on its sibling's settle, so the parent is the recipient and a run with
no parent writes none. The row is written in the same transaction as the terminal
state, and the delivery pass enqueues one `settle` control message per owed
recipient or closes the row itself when the recipient is gone.

### The control plane

The supervisor owns it and the projection is its only writer. It holds the run
rows (status, lane, parent, generation token, both cursors, the rollup), the
trace rows, the gate and request rows, the control outbox with its applied
record, the settle rows, the run-to-store rows that name each run's file and
lock, and the `plans` rows: one per claimed run holds the resolved launch plan,
written in the same transaction as the claim so a restarted supervisor can answer
a child's bootstrap; one for a group's run holds the access policy the group
opened under, written with the group and run rows so a queued member keeps that
policy across a restart. A plan row never holds the provider configuration; the provider is
resolved fresh at bootstrap from the definition's model. A run's row is what every read surface serves, so `/delegates:list`,
`delegate_status` and the inspector answer with no child alive. A row may lag a
run's own store by one feed record: a record the child committed but has not
published yet is visible in its store and not yet in the plane, and both are
consistent with themselves.

The plane is created fresh on first open. There is no store the supervisor takes
over, no lease over it and no second writer: the supervisor's process is the only
party that opens it for writing.

### A run's store

One child process per run opens it, after it takes the run's lock, and it is the
same durable store a run has always committed into: the conversation, the
checkpoints, the documents and the usage ledger. This is what a resume re-reads,
and it is why a child that dies loses nothing it committed. The store is never
opened by the supervisor, and a child never opens another run's store.

### Lock files

The lock file is the single writer's gate and the orphan registry. A child
writes `{ pid, generation, runId }` into `<store>.lock` before it opens the
store; an exclusive create is what makes one process the writer. The file is the
only artifact that names a process, so it is what the start sweep reads:

- a lock whose pid is dead is removed with one `lock.reclaimed` line;
- a live pid the supervisor's spawn table does not hold is killed with one
  `orphan.reaped` line, because a restart started no child and adopts nothing.

A reap kills the process, awaits its exit and then forgets the row; a killed
child's lock is removed by the sweep or by the reclaim before the next spawn.

### A store written before this change

The version before the process boundary wrote one store per session,
`<sessionDir>/delegates-<sessionId>.sqlite`, and served every read from it. This
version does not read that file. When a supervisor opens a session directory that
still holds one, it writes exactly one `store.legacy` line naming the old file and
the layout it writes instead, starts a fresh control plane, and resumes nothing.
The old file is left byte-for-byte where it is: read, never migrated, never
deleted. A person who wants its runs back runs the older package once.

### Retention

A closed run's store, its trace rows, its run-to-store row and its lock file are
removed once `retention.windowMs` has passed since its terminal fact, by the pass
that runs at supervisor open and after a terminal (debounced). Every guard that
keeps a store writes one `retention.kept` line naming its reason: a row that is
not terminal, a row with no store, a window still open, a run in the spawn table,
an undelivered settle row, an undelivered control row, a lock a live process
holds, a lock it cannot read, and a remove the file system refused. A run's row
keeps its rollup, so a pruned run still appears in `/delegates:list` with its
answer and its lane count.

### Cold start

The **cold-start median** is 819 ms (ten boots, samples spanning 815–822 ms). It
is the time from `Spawner.spawn` to the first state record folded into the
control plane — the same clock `src/child/integration.test.ts` takes — measured
here on Node v26.14.0 on macOS arm64, with the loader's disk cache warm as
`src/child/launcher.mjs` leaves it after one run. The gate's ceiling is three
times `process.spawnTimeoutMs` (15000 ms), not the 5000 ms value itself: the
median sits about six times under the spawn budget, and a loaded full-suite run
has measured 5.1 s, so a regression is caught without a flaky gate. A cold start
is not what a slow launch measures.

### The child's runtime

`process.childRuntime` in `delegates.json` names the executable a child starts
under. Its three values are `inherit` (the default), `node` and `bun`.

- `inherit` runs the child with the host's own executable, `process.execPath`.
  Nothing is detected and nothing switches: a Pi started with `node` gives a Node
  child, and a Pi started with `bun` gives a Bun child.
- `node` and `bun` are names taken from `PATH`, the same way a shell resolves
  them. `child.spawned`'s `command` field names the executable the supervisor
  asked for. A name that is not on `PATH` fails the spawn and the claim is refused
  with a spawn failure; there is no retry under a second runtime, because a
  second process would be a second pid for one run.

The setting exists because the two runtimes differ in boot cost, not in what a
child does. Measured here on Node v26.14.0 and Bun 1.4.2, macOS arm64, taking the
child's own entry to `main()` with the loader's disk cache warm: Node 420 ms, Bun
233 ms. With the loader's disk cache removed, Node pays 872 ms once and Bun 245 ms.
A real Bun-hosted session has answered a delegated turn end to end, including the
control plane, the socket and the settle reap.

Each run store is opened by one process at a time, so mixing the runtimes never
shares a database handle: the file is portable SQLite, and the host reads a
Bun-written store only after the child has gone. Pi's own floor is Node 22.19 and
it does not support Bun upstream, so `inherit` exists to follow a Bun host rather
than fight it, and `node` is the escape hatch when a Bun child misbehaves.

### The child's environment

`policy.env` names what the child's process inherits. There are two modes and no
pattern filter between them:

- `inherit` (the default) spawns with `extendEnv: true`, so the child gets the
  supervisor's whole environment. That includes provider keys, `AWS_*`,
  `GITHUB_TOKEN`, `SSH_AUTH_SOCK`, a proxy and a private CA.
- `allowlist` spawns with `extendEnv: false` and exactly the names it lists:
  `PATH`, `HOME`, `TMPDIR`, `SHELL`, `TERM`, `USER`, `LANG`, `LC_ALL`,
  `LC_CTYPE`, `TZ`, plus the nine `PI_DELEGATES_*` values the child dials with.
  Every other name is gone, because a name the list does not hold is simply not
  passed. `NODE_OPTIONS`, `XDG_*`, proxy variables and TLS trust do not survive:
  `inherit` is the documented escape for a host that needs one.

  On Windows the list keeps `HOME` but not `USERPROFILE`, `SystemRoot`, `PATHEXT`
  or `APPDATA`, so a child that starts a process of its own can miss them. Use
  `inherit` on a Windows host until `allowlist` has been proven there.

A `bash` child inherits the filtered environment too, so a command it runs sees
the same names. `HOME` still points at the supervisor's home, so a shell can
read dotfiles there that the policy does not deny: the allowlist bounds the
environment, not the file system. The path policy refuses a delegated `read` of
a denied root, and the OS sandbox above blocks a `bash` child from the same
roots.

No provider loses its key to `allowlist`. The supervisor resolves the model's
credential once (`src/runtime/provider.ts`) and the frame carries it; the child's
store answers for that provider and for no other (`src/child/models.ts`), so the
matrix of "which providers authenticate from the credential store alone" has one
row for every provider: all of them. What `allowlist` can still cost a provider
is a proxy or CA variable its own SDK reads from the process — `inherit` is the
escape, and `src/child/models.test.ts` pins that the frame's key is the only
credential the child resolves.

## Composition

### The supervisor's seams

[`makeSupervisorGraph`](./src/layers.ts) builds the supervisor graph, and it is
one of the two graphs in this package. Its own services are the seams a test may
double: `ControlPlane`, `Projection`, `LaunchCatalog`, `ControlOutbox`,
`Spawner`, `Children`, `RunRouter`, `SettleBus`, `Retention`, `RetentionSignal`,
`GroupCoordinator`, `Broker` and `SessionServer`. Beside them it takes the six
domain seams (`ClockService`, `TimersService`, `LogSinkService`,
`ModelSourceService`, `SkillsCatalogue`, `McpHostService`) and the platform's
`FileSystem` and `Path`. No storage seam exists here, so no run store can open in
the supervisor's process.

The consumer supplies the skill metadata (`SupervisorConfig.skills` or
`SessionConfig.skills`). A host extension scans Pi's configured skill paths with
the host package's `loadSkills` and passes the resulting `{ skills, diagnostics }`;
the child cannot import that package because Pi installs extensions with peers
suppressed and the child runs outside Pi's loader aliases. The bootstrap frame
carries only the metadata for the run's declared skills, and the child builds its
catalogue from that frame. Both config fields are required; an embedder that
supplies an empty scan resolves no skill.

The session socket is not a tag. [`transport/endpoint.ts`](./src/transport/endpoint.ts)
derives its one path from the session id and the supervisor's generation, and
[`transport/socket.ts`](./src/transport/socket.ts) binds it; the supervisor is
the socket's only server and serves three calls up and one control stream down.
A test that needs a child's side of that socket uses `fakeSessionEndpoint`
(`test-support/fake-session-endpoint.ts`), which implements `ChildLink` over a
value.

### The child's seams

One child process per run builds its own session graph in `ChildGraphBuilderFromInvocationLayer`
([`src/layers.ts`](./src/layers.ts)): the same graph a host session builds, with
that run's store, its registry, its MCP connections, its execution environment
and its scheduler. Its environment-specific seams are the seven
`SessionSeams` ([`src/runtime/handle.ts`](./src/runtime/handle.ts)) lists —
`StorageService`, `ClockService`, `TimersService`, `LogSinkService`,
`ModelSourceService`, `SkillsCatalogue` and `McpHostService` — and three
graph tags it alone provides: `ChildLink` (the one socket),
`StoreLock` (the run store's lock) and `ChildGraphBuilder` (the store open and
the graph build). A seam is a tag whose binding is environment-specific.
[`docs/effect-conventions.md`](../../docs/effect-conventions.md) holds the layer
and naming rules. A doubled seam (`SeamDoubles` in [`src/layers.ts`](./src/layers.ts))
replaces the production default in place, so a test builds the same graph the
entry does and every other seam stays production.

The session graph's own order is seams, then harness, then bridge, then the
harness and commit services, then runtime. The harness opens the store and runs
the tasks. The bridge is the one path every harness call takes. The runtime is
the session's public value: the store, the harness, the bridge and the effects a
call site reads. `openSessionRuntime` owns that graph. It returns a
`SessionHandle` ([`src/runtime/handle.ts`](./src/runtime/handle.ts)), which holds
`runtime`, `run` (one effect inside the graph's context) and `close`. The
extension entry keeps the current handle in a `Ref` and never holds the
`ManagedRuntime`. `close` is that runtime's `dispose`. `closeWithin`
([`src/extension/revocation.ts`](./src/extension/revocation.ts)) bounds the wait,
and `close` can be awaited twice.

Two tags live inside the graph and name no seam: `DurableHarness`
([`src/runtime/harness.ts`](./src/runtime/harness.ts)) is the read half of the
harness port plus the borrowed committer, and `CommitService`
([`src/runtime/commit.ts`](./src/runtime/commit.ts)) is every commit, with
`TxService` provided for one call. `CommitServiceLayer` requires
`DurableBridge`, so each commit crosses the bridge inside that layer and keeps
its abort signal and its closed-session guard. `SessionSeams` is unchanged: the
harness and the bridge are not environment-specific bindings, and a test that
instruments the harness replaces its graph binding through the graph overlay, not
through a seam field.

### The order of an open

The supervisor's open runs in one order, and
[`openSupervisorRuntime`](./src/layers.ts) is the only caller. It reads the
config, names a store written before this change once, sweeps the session
directory's stale sockets, then builds the graph and opens the plane. Four start
passes follow over that plane: `Children.sweepOrphans`, one `SettleBus.pass`,
the retention pass, and the idle watch's first beat.

The sweep reads the `<store>.lock` files the children wrote, not the run rows: it
reclaims a lock whose pid is dead with one `lock.reclaimed` line, and it kills
every live pid its spawn table does not hold with one `orphan.reaped` line. It
adopts nothing, so a live pid a restart did not start is a process holding a
store lock and goes. The settle pass then enqueues whatever an applied-control
cursor never reached. Neither pass spawns a child: a run is answered from the
plane at open, and its child comes back on the first read or action that needs
one.

The child's boot is one order too. It dials the one socket, receives the frame,
takes its lock, opens its store, builds its graph, publishes its first state —
that fold is readiness — and then replays the supervisor's tail. Its heartbeat
starts after readiness and stops at the terminal state.

The inspector does not join the graph. `openInspectorActivation`
([`src/layers.ts`](./src/layers.ts)) builds `InspectorLayer` fresh in its own
`Scope` through `handle.run`, so a keypress after a teardown gets a new instance
whose `finish` has not run. `teardownActivation`
([`src/extension/inspector-command.ts`](./src/extension/inspector-command.ts))
closes the overlay, unmounts the strip, runs the remaining sinks, interrupts the
subscription, then closes the activation's scope.

### A new seam

`src/layers.ts` is the only file that builds a graph. It defines no service
construction of its own: each service defines its module-level layer beside its
tag (`ClockServiceLayer(now)`, `McpHostServiceLayer(options)`,
`McpHostServiceAdoptLayer(host)`). The file merges those layers with the
graph-internal `SessionCore`, the bridge, the harness service, the commit service
and the runtime layer, and it is the only production file that holds a
`ManagedRuntime`. `test-support/platform.ts` holds its own for the platform
helpers.

A new session seam costs seven edits under `src`, plus one in the test fixture.
Add a member to `SessionSeams` ([`src/runtime/handle.ts`](./src/runtime/handle.ts)),
a field to `SessionConfig` and one to `SeamDoubles`, a line to `SessionSeamsLayer`
(all three in [`src/layers.ts`](./src/layers.ts)), a field to `HarnessParts` and
one to `SessionRuntime`, and a line to `buildSessionRuntime` (all three in
[`src/runtime/session.ts`](./src/runtime/session.ts)). The fixture helper
`test-support/seams.ts` names the new field so a test can double it.
