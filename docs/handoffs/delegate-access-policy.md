# Handoff: delegated access policy (layers 1, 2 and 3)

## Goal

Refuse a delegated child's `read`, `write` or `edit` when the path resolves inside a denied root, give the spawned child a bounded environment under `policy.env: "allowlist"`, and bind the delegated `bash` tool with an operating-system boundary. The tool policy is a denylist, not a workspace boundary: a refused call returns a blocked result naming the matched root, writes one `policy.refused` line and never parks; the supervisor resolves the policy once and the child enforces the frame's copy so a child cannot widen it. Layer 3 uses `sandbox-exec` on macOS and `bwrap` on Linux, and refuses bash when the sandbox tool is missing.

## Status

- **Done** — config group `policy` (`env`, `paths.deny`, `paths.allow`): 23 shipped deny roots, 3 template allows, `parseRoot` validation (brackets, `~user`, drive-relative hints), config entries extend and never replace.
- **Done** — policy engine `src/domain/policy.ts`: `decide`, `normalizeCallPath`, `toMatchForm`, ancestor matching, longest-existing-ancestor canonicalisation, `resolveRoots`, `launchPolicy`, compiled-glob cache; path resolution mirrors the durable tools (`file://`, `~user`, lexical `..`/`.`, and the `read` fallback variants); table in `policy.test.ts`.
- **Done** — enforcement: `guardedTool` in `gates.ts` (policy before gate), the one wrap site in `extensions.ts`, guard bound whenever a coding tool is selected; `policyRefusalText` bounded at 120 chars with a `…` marker.
- **Done** — supervisor: resolved once in `layers.ts`, carried in `LaunchPlan` and `BootstrapFrame`, rehydration of old rows to the resolved shipped list, nested widen refusal, `policy.*` diagnostics refuse every claim; a group run records its opening policy in its plan row so a queued member resumed after a config edit keeps it (legacy group rows without the record fall back to the router's policy).
- **Done** — environment allowlist: `envFor`, `ALLOWLIST_ENV`, `extendEnv: false`; real-process probe in `spawner.test.ts`; `test:node` for real children.
- **Done** — scripts and gates: `packages/delegates/scripts/policy-check.ts` (`check:policy`), root `check:full` = `check` + `test:node` + `check:policy`; `docs-contract.test.ts` pins the OPERATIONS root list, the reach-section sentences and the §16 token list.
- **Done** — child model path: `src/child/models.ts` honours the frame's `baseUrl`/`headers`; `src/child/run.ts` fills the frame's model into the run input via `fillHost` (previously `no_model`).
- **Done** — docs: `OPERATIONS.md` "What a delegated child can reach" and "The child's environment", `README.md` policy group, `TESTING.md` §16, `.changeset/delegate-access-policy.md`; plan amended locally with "Amended after implementation" notes, including layer 3 and the lexical resolver.
- **Done** — the two spawned-child refusal cases from Slice 2 (`a child refuses read of <agentDir>/auth.json…`, `a child refuses read @<agentDir>/auth.json`), backed by `packages/delegates/test-support/model-stub.ts` (an OpenAI chat-completions SSE server) and proved in process by `src/child/models.test.ts` before the real child runs in `test:node`.
- **Done** — scripted P3/P4 coverage in `test:node`: a spawned child's task, store record and log lines under `inherit` and `childRuntime: "bun"`; a workflow script waiting for a sibling's settle over real children. The workflow case exposed and fixed child control delivery: the control stream now runs beside the task, and a terminal settle is enqueued before the finished child is reaped.
- **Done** — root `AGENTS.md` names `bun run check:full` as the commit gate.
- **Done** — layer 3 `src/runtime/bash-sandbox.ts`: macOS seatbelt profile (deny `file-read*`/`file-write*` for resolved roots as POSIX-ERE regexes, allows after denies) and Linux `bwrap` (fresh tmpfs over each existing denied directory and an empty file over each denied file, rebuilt by an Effect-based scan before every bash call, allowed paths under a mask bound back after it, `--unshare-pid`, fresh proc and dev mounts); delegated `bash` wired in `src/runtime/extensions.ts` before the gate guard; missing `sandbox-exec`/`bwrap` (and Windows) returns a blocked result without running the command. A directory the Linux scan cannot list is masked only when a deny root can reach inside it, and a literal allow path beneath it is restored. Tests in `src/runtime/bash-sandbox.test.ts` (including per-call masks, unlistable-directory masking/restoration and unrelated directories; Linux-only tests skip Windows), real refusal in `src/domain/policy-journey.test.ts`, `scripts/policy-check.ts` prints `bash-allowed=ok` and `bash-cat=refused`; `docs-contract.test.ts` pins the OPERATIONS wording and token list.

## Next action

Layers 1, 2 and 3 have no open work. On Linux, `bwrap` rescans and rebuilds its masks before every `bash` call; the Effect-based scan runs in bounded batches, scans from the filesystem root for any-depth roots (so a call can wait on it), masks a directory it cannot list only when a deny root can reach inside it, and restores a literal allow path beneath a mask. A denied file whose parent directory is not masked and which is created after the scan, including while the shell runs, is not masked. Network egress remains outside this package and MCP tools remain outside the path policy.

## Verification

Run from the repository root unless a path is given. All were run for this handoff.

| Command                                                                                                        | Observed result                                                                                           |
| -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `bun run check:full`                                                                                           | exit 0 — root 200 files / 2514 tests; `test:node` 9 passed; `check:policy` ends `policy-check=ok`         |
| `bun run test:shuffle`                                                                                         | exit 0 — 3 shuffled runs, each 200 files / 2514 tests                                                     |
| `bun run build`                                                                                                | exit 0 — every package typecheck 0                                                                        |
| `cd packages/delegates && bun run check:identity`                                                              | exit 0 — `One realpath per shared package.` (there is no root-level `check:identity` script)              |
| `cd packages/delegates && bun run check:policy`                                                                | exit 0 — 10 lines, `bash-allowed=ok`, `bash-cat=refused`, `policy.refused=7 log=clean`, `policy-check=ok` |
| Negative: a copy of `scripts/policy-check.ts` with the deny list emptied and the environment-file pair dropped | exit 1 — the first refusal check fails, so the script is not vacuous                                      |

## Files

- `.qrspi/plans/20261213-delegate-access-policy.md` — the reference; **gitignored** (`.gitignore:49`), so its amendments live only here and in the changeset.
- `.changeset/delegate-access-policy.md` — the tracked decision record and release note.
- `packages/delegates/src/domain/policy.ts` and `policy.test.ts`, `src/domain/policy-journey.test.ts` — engine and model-driven journey.
- `packages/delegates/src/runtime/config.ts` (defaults, `pickRoots`, `pickEnv`, `policyDiagnostics`) and `config.test.ts`.
- `packages/delegates/src/domain/orchestration/gates.ts` (`guardedTool`, log line) and `gates.test.ts`; `launch.ts` (`fillHost`, `decodeLaunchRequest`).
- `packages/delegates/src/runtime/extensions.ts`, `router.ts`, `session-server.ts`, `spawner.ts`, `src/layers.ts` — wiring, claim, rehydrate, spawn.
- `packages/delegates/src/runtime/bash-sandbox.ts` and `bash-sandbox.test.ts` — layer 3 seatbelt profile, `bwrap` masks and fail-closed bash wrapper.
- `packages/delegates/src/runtime/extensions.ts` — installs the sandboxed bash tool under a non-empty policy before the gate guard wraps it.
- `packages/delegates/src/child/models.ts` (+ test), `src/child/run.ts` (+ test), `src/child/main.ts`, `src/child/integration.test.ts` — the child model path, control stream and real-child gate.
- `packages/delegates/test-support/model-stub.ts` — the local OpenAI chat-completions endpoint the in-process test and the spawned child use.
- `packages/delegates/scripts/policy-check.ts`, `package.json` (root `check:full`, package `test:node` / `check:policy`).
- `packages/delegates/OPERATIONS.md`, `TESTING.md`, `README.md`, `src/docs-contract.test.ts`.
- `packages/delegates/test-support/child-tools.ts`, `policy-fixture.ts`, `fixtures/spawn/env-writer.mjs`.
- `AGENTS.md` (root) — the commit gate names `bun run check:full`.

## Open questions

1. **Script or drop the two spawned-child refusal cases?** Resolved: scripted with the OpenAI chat-completions stub in `test-support/model-stub.ts`; both cases run in `test:node`.
2. **Layer 3.** Resolved: built as the OS boundary around `bash` (deny roots only, fail closed), see Status.
3. **Should `check:full` become the documented commit gate?** Resolved: root `AGENTS.md` now names `bun run check:full`.

No blockers: the working tree is green and the change is ready for review.

## References

- Plan: `.qrspi/plans/20261213-delegate-access-policy.md` (decisions D1–D43; eight in-place amendments).
- Changeset: `.changeset/delegate-access-policy.md`.
- Operations: `packages/delegates/OPERATIONS.md` §"What a delegated child can reach", §"The child's environment", §"Failure log".
- Manual checklist: `packages/delegates/TESTING.md` §15 (`P5`) and §16 (`X1`–`X5`, "The spawned child", "Recorded results").
- Repo conventions: `docs/effect-conventions.md`, root `AGENTS.md`.

## Skills

- **`tdd`** — the stub must be proven by an in-process failing test before the integration case is written, and the repo's Effect code needs its red-green order.
- **`writing-for-agents`** — every doc edit here (TESTING, OPERATIONS, plan amendments, changeset) is agent-facing prose with checkable claims.
- **`effect-ts`** — the package is Effect-based; read it plus `docs/effect-conventions.md` and `packages/delegates/node_modules/effect/AGENTS.md` before editing `src/domain/policy.ts`, `src/layers.ts`, or any test using `it.effect`.

Fixtures use synthetic values only (`sk-live-*`, `sk-policy-check-secret`); no real credential was read. The host's real credentials live in `<agentDir>/auth.json` and under `~/.ssh/**` — paths the policy is meant to refuse, never open by hand.
