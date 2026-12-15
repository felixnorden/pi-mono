---
"@ftrdotdev/pi-delegates": minor
---

Refuse a delegated tool call whose path resolves inside a denied root, and add
the `policy` config group that decides which roots those are.

`policy.paths.deny` ships twenty-three roots (SSH, cloud, cluster and GPG
material, stored logins, registry and database credentials, the gcloud and Azure
CLIs' stores, any-depth `.env` files, direnv's `.envrc`, the `*.env` form,
`*.pem`, `*.key`, and the agent directory's JSON files at the top level and
nested) and `policy.paths.allow` ships three template names. A config entry extends a list, never replaces it, and an
allow beats every deny. A registered definition may add roots; a nested launch
inherits its parent's pair and cannot widen it.

A refused call returns a blocked result naming the matched root, and the agent is
told to ask for a narrower task. One `policy.refused` line records the run, the
tool, the rule and the reason, never the path or the file's contents. The
supervisor resolves the configured pair once when it builds its graph, records it
in each claim's launch plan, and hands it to the child in the bootstrap frame, so
a run parked across a restart keeps the rules it started under and an old plan
row resumes under the shipped list. A group run records its opening pair in its
own plan row too, so a member still queued when the supervisor restarts keeps
that pair.

The policy binds the model's `read`, `write` and `edit` through the tools' own
path resolution, including `file://`, `~user`, lexical `..` and the read tool's
fallback name variants. A delegated `bash` process is bound by the operating
system: on macOS it runs under a generated `sandbox-exec` seatbelt profile, on
Linux under `bwrap` with a fresh tmpfs over each existing denied directory and an
empty file over each denied file, rebuilt before each bash call by an Effect-based
scan. Existing allowed paths beneath a masked directory are bound back after the
mask, and an unlistable directory is masked only when a deny root can match inside
it. When the sandbox tool is missing, `bash` refuses to run and returns a blocked
result instead of falling back to an unsandboxed shell. The network is not
restricted, and on Linux a denied file whose parent directory is not masked and
which is created after the scan (including while the shell runs) is not masked;
both limits are documented in `OPERATIONS.md`.

`policy.env` is new too: `inherit` (the default) hands the child the host's whole
environment, and `allowlist` spawns it with `extendEnv: false` and exactly the
ten names it lists plus the nine `PI_DELEGATES_*` values.

A root must be absolute: it starts with `/`, `~`, `<agentDir>` or a drive letter,
and the `~` or each token is followed by `/` or ends the root, so `~user/.ssh/**`,
`<agentDir>x/*.json`, a second `<HOME>` token, Windows `..` traversal or a
trailing `\` are refused by name instead of expanding into a path no one wrote.
A launch refused for its definition's own root, or for a malformed `policy`
config entry, writes one `policy.refused` line with `reason: "invalid"` and no
`runId`, because no run exists yet.

A delegated child now uses the endpoint its host resolved: the frame's `baseUrl`
and headers reach the model the child asks for, so a gateway or private deployment
works in the child and not only in the supervisor. The child also fills the
frame's model into its own run input, the way a host launch does; without it a
spawned child settled `no_model` before its first turn.

A child's control stream now runs beside its task, so a settle, stop or steer
message reaches a task that is waiting on a signal or a model turn. A finished
child's settle is enqueued before the child is reaped, so a workflow script that
waits on its sibling resumes instead of stalling.
