# Handoff: delegates introspection

## Goal

Add live introspection to `pi-delegates`: `/delegates` toggles a push-driven, house-bordered status
strip over the editor, `ctrl+space` and `/delegates:overlay` open a selectable floating overlay, and the
inspector reuses the existing view model, gate decisions and control verbs. The feature must land as
the 11 slices of `.qrspi/plans/delegates-introspection.md`, verified by the repository checks.

## Status

- Plan Slices 1–11: done.
- Conventional commits for the feature (8 commits, `460c8f6`..`e68c2f8`): done.
- Automated checks for delegates, tui, tracker, inquiry, qrspi, root build/lint/fmt: done, all green except the two pre-existing tracker eval failures.
- Integration: `feat/agent-delegates` (`f52f594`, skills on definitions) is merged into this branch; the delegates suite is now 38 files and 367 tests.
- Code review against the plan: done. Result: 3 major and 18 minor findings.
- Follow-up review after the fixes: 2 major and 3 minor findings; all fixed.
- Second follow-up review: 3 major and 3 minor findings. Five are fixed (group expansion, session-level gate alerts, group identity, notification logging, duplicate manual step). Major finding M3, the unrun interactive gates, remains open.
- Major finding M1 — end-path `finish` is not uninterruptible, so a runtime end racing a scope close can skip every detach: fixed. `finish` now wraps its steps in `Effect.uninterruptible`; `close.test.ts` interrupts the end fiber from the repaint timer's `clearTimeout` and proves every observation detaches exactly once.
- Major finding M2 — restore/fork/branch/shutdown tests bypass the `session_start` / `session_tree` / `session_shutdown` handlers: fixed. `entry.ts` accepts inspector overrides, tears the previous activation down on a second `session_start`, and `entry.test.ts` drives reload/resume/new/fork/branch/shutdown through `stub.fire(...)`.
- Follow-up major finding M4 — `restoreInspector` and `syncInspectorBranch` had no `host.mode` guard, so an RPC session start with an active marker built the layer and called `setWidget`: fixed. `activate` now returns unless `host.mode === "tui"`; `entry.test.ts` asserts an RPC start attaches nothing and mounts nothing.
- Follow-up major finding M5 — activation, restore, branch sync and teardown were not serialized; two callers could both build, and teardown could miss an in-flight activation: fixed. A lifecycle queue in `inspector-command.ts` runs one operation at a time; two tests cover two presses before the first settles and a teardown during an activation.
- Follow-up minor findings: the close-order test now records `consumer-interrupted`; the repaint assertion rejects every `inspector.*_failed` entry; the new entry tests clean up through `afterEach`.
- Coexistence guard: it now refuses only when `pi-subagents` contributes a loaded tool or extension command, not when the package appears in settings or only supplies skill/prompt commands. `pi -ne` therefore keeps `pi-subagents` installed without blocking the session; README and TESTING reflect this.
- Inspector shortcut: the default is now `ctrl+space`, configurable through `~/.pi/agent/delegates.json` (`{"inspectorShortcut":"..."}`) or `PI_DELEGATES_INSPECTOR_SHORTCUT`. The strip hint follows the resolved key.
- Terminal rows now show `stopped · took 12s` or `answered · took 1m 12s`, using the task's `startedAt`/`endedAt`; the row's changing age is dropped once it finishes. `enter` and `i` expand a row, while `s`, `a` and `d` remain the only writes. The overlay footer names the new bindings.
- An expanded row keeps the cursor on its first line; its detail lines are indented under a `├`/`│`/`└` rule, styled dim, and the row-list window scrolls to keep the whole span visible.
- Nested overlay: a `fanout` or review parent is one row. `enter`/`i` opens its child rows, indented and selectable; the Gates section stays visible below the tree. A waiting child with one gate routes `a`/`d` to the parent run that owns the gate.
- Gate alerts: a session-level watcher observes the gate index even while the inspector is off. A newly pending gate shows one warning notice and injects one follow-up message into the parent session. Announced gate ids are session entries, so toggling the inspector or reloading does not repeat the alert. The message tells the agent to ask the user and not decide the gate itself. Rejected agent messages are logged as `inspector.notify_failed`; the toast still lands.
- The row-list window treats an opened parent and its indented children as one span, so a parent near the bottom still reveals the children it opened. A single agent whose definition is named `fanout` or `review` is no longer misclassified as a group.
- Major finding M3 — plan manual gates not observed (overlay geometry/focus, `ctrl+space` delivery, reload/fork/branch restore, forced close in a live session): script recorded under "Manual gates (M3)"; awaiting the user's interactive run. Step 1 now starts from the runnable `packages/delegates/examples/gated.ts` fixture, because the package presets carry no gates.
- Plan contradictions (D4 child order, Slice 5 repaint assertion, Slice 4 `run:<parent>` address, teardown order, `rg` check counts): resolved by amending the plan. D4 now says children are newest first; Slice 5 says the end clears the timer; Slice 4's expected attach list omits `run:<parent>`; Desired End State matches Slice 11's teardown order; the counts are `Queue.sliding` 2 and `observeTaskGraph` 3, and the source-only checks exclude tests.
- Minor findings (dead `"inspect"` verb, status-line-after-close race, unhandled action rejection, missing tests, `rg` check counts, manifest test title, clock polling, comment drift, unrelated `GateDoc` proof, row-list cache, strip clauses): fixed.
- `skills-lock.json` left modified in the working tree (pre-existing, unrelated): untouched by user decision.

## Next action

The code work is complete, including the five review fixes. Run the interactive script under "Manual gates (M3)" and record the result for
each step, including the child-row approval and gate-alert cases; M3 is the only open finding. Then review
`git status`, commit the changed files, and decide separately whether to commit `skills-lock.json`.

## Verification

Observed in this worktree after the nested overlay and gate-alert follow-up. Run from the repository root unless noted.

| Command                                                                     | Observed result                                                                                                      |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `cd packages/delegates && bun run test`                                     | 38 files, 367 tests passed                                                                                           |
| `cd packages/delegates && bun run typecheck`                                | exit 0 (pre-existing effect suggestions only)                                                                        |
| `cd packages/delegates && bun run lint`                                     | exit 0                                                                                                               |
| `cd packages/delegates && bun run fmt:check`                                | `All matched files use the correct format.`                                                                          |
| `cd packages/delegates && bun run check:identity`                           | `One realpath per shared package.`                                                                                   |
| `cd packages/tui && bun run test`                                           | 24 files, 381 tests passed                                                                                           |
| `cd packages/tui && bun run typecheck`                                      | exit 0                                                                                                               |
| `cd packages/tui && bun run lint`                                           | exit 0 (pre-existing `no-control-regex` warnings)                                                                    |
| `cd packages/tui && bun run fmt:check`                                      | `All matched files use the correct format.`                                                                          |
| `cd packages/tracker && bun run test --exclude "evals/**"`                  | 19 files, 389 tests passed                                                                                           |
| `cd packages/tracker && bun run test`                                       | 624 passed, 2 failed: `evals/pass.test.ts`, `evals/rules.test.ts`; pre-existing, `evals/data/labels.jsonl` is absent |
| `cd packages/inquiry && bun run test`                                       | 12 files, 247 tests passed                                                                                           |
| `cd packages/qrspi && bun run test`                                         | 63 tests passed                                                                                                      |
| root `bun run build`                                                        | exit 0                                                                                                               |
| root `bun run test`                                                         | 624 passed, 2 failed in `packages/tracker/evals`; pre-existing and outside this feature                              |
| root `bun run lint`                                                         | exit 0                                                                                                               |
| root `bun run fmt:check`                                                    | exit 0                                                                                                               |
| `rg -n "Layer.scoped" packages/delegates/src`                               | no matches                                                                                                           |
| `rg -c "Queue.sliding" packages/delegates/src/presentation/inspector.ts`    | 2 (plan now expects 2)                                                                                               |
| `rg -c "observeTaskGraph" packages/delegates/src/presentation/inspector.ts` | 3 (plan now expects 3)                                                                                               |
| `rg -n "Effect.runPromise                                                   | Effect.runSync                                                                                                       | Effect.runFork" packages/delegates/src/presentation --glob '!_test_'` | no matches (the test helper is excluded) |
| `rg -c "ManagedRuntime.make" packages/delegates/src/extension`              | 1                                                                                                                    |
| `rg -c "registerCommand" packages/delegates/src/extension/commands.ts`      | 2 (total 3 with `/delegates:overlay`)                                                                                |
| `rg -n "entries.some" packages/delegates/src/extension`                     | no matches                                                                                                           |
| `git status --short`                                                        | the changed source and test files, ` M skills-lock.json`, and the untracked handoff; `.qrspi` is gitignored          |

Not run: the plan's manual gates. They need an interactive Pi session; see "Manual gates (M3)".

## Files

Read first:

- `.qrspi/plans/delegates-introspection.md` — the reference; read the amendments, the 11 slices and the Final Verification.
- `.qrspi/designs/delegates-introspection.md`, `.qrspi/outlines/delegates-introspection.md`, `.qrspi/research/delegates-introspection.md`.
- `packages/delegates/src/presentation/inspector.ts` — service, queue, consumer, repaint, `finish`, end event.
- `packages/delegates/src/extension/inspector-command.ts` — activation, marker, surfaces, restore, teardown, actions.

Change for the findings (all applied):

- `packages/delegates/src/presentation/inspector.ts` — `finish` is one uninterruptible effect; `onEndFiber` is the test seam M1 needs; `onConsumerInterrupted` is the order seam.
- `packages/delegates/src/presentation/close.test.ts` — M1 interruption test and the consumer-interruption order assertion.
- `packages/delegates/src/extension/entry.ts` — `inspector` overrides and the teardown on a second `session_start`.
- `packages/delegates/src/extension/entry.test.ts` — reload, resume, new, fork, branch and shutdown driven through `stub.fire(...)`; the RPC no-surface test; `afterEach` cleanup.
- `packages/delegates/src/extension/inspector-command.test.ts` — the handler-level duplicates removed; status-line-after-close and rejected-action tests; the second-verb overlap test (it lives beside `dispatchAction`, not in `actions.test.ts`); concurrent activation and teardown tests.
- `packages/delegates/src/extension/inspector-command.ts` — TUI-mode guard, serialized lifecycle queue, latest-dispatch status line, caught rejection, `action` test seam, no dead `inspect` verb.
- `packages/delegates/src/presentation/shortcut.ts`, `packages/delegates/src/extension/shortcut.ts` — default `ctrl+space`; reads `delegates.json` and `PI_DELEGATES_INSPECTOR_SHORTCUT`.
- `packages/delegates/src/domain/view.ts`, `packages/delegates/src/presentation/snapshot.ts` — terminal views and rows carry the fixed `durationMs`; terminal rows drop live age/tool.
- `packages/delegates/src/presentation/overlay.ts`, `packages/delegates/src/presentation/wording.ts`, `packages/delegates/src/presentation/actions.ts` — enter expands; `took` renders finished rows; no `primary` verb remains.
- `packages/delegates/src/presentation/wording.ts`, `packages/delegates/src/presentation/strip.ts` — the counter hint follows the resolved shortcut.
- `packages/delegates/src/extension/shortcut.test.ts` — default, file, environment, option precedence, and invalid fallback.
- `packages/delegates/src/domain/view.test.ts`, `packages/delegates/src/domain/shapes.test.ts` — a real terminal task reports `durationMs`; live and missing-timestamp cases stay null.
- `packages/delegates/src/presentation/snapshot.test.ts`, `packages/delegates/src/presentation/overlay.test.ts` — finished rows render `took` and drop stale age/tool; `enter` expands both row kinds and dispatches no action.
- `packages/tui/src/components/row-list.ts`, `packages/tui/src/components/row-list.test.ts` — optional `indent` nests child rows; multi-line rows keep the cursor on the first line, indent detail under `├`/`│`/`└`, and keep the detail span in the window.
- `packages/delegates/src/extension/guard.ts`, `packages/delegates/src/extension/host-signals.ts` — the coexistence guard reads loaded tools and extension commands, ignoring skill and prompt commands.
- `packages/delegates/src/extension/guard.test.ts`, `packages/delegates/src/extension/host-signals.test.ts`, `packages/delegates/src/extension/entry.test.ts` — loaded-signal refusal and the installed-but-disabled case, including a pi-subagents skill command.
- `packages/delegates/test-support/stub-pi.ts` — command doubles carry `extension`/`skill`/`prompt` kinds.
- `packages/delegates/src/presentation/overlay.ts` — dead `"inspect"`/`"primary"` verbs removed from `OverlayVerb`; enter expands instead of acting.
- `packages/delegates/src/presentation/actions.ts` — dead `inspect`/`primary` branches removed.
- `packages/delegates/src/presentation/repaint.test.ts`, `packages/delegates/test-support/inspector-clock.ts` — `fire` waits on a `Deferred`; the real sleeps and poll loops are gone; the failure assertion covers every `inspector.*_failed` code.
- `packages/delegates/src/presentation/strip.test.ts` — `queued` clause and running-before-waiting.
- `packages/delegates/src/presentation/activity.test.ts` — the unrelated `GateDoc` write proof.
- `packages/tui/src/components/row-list.test.ts` — the cache test now observes a cache hit.
- `packages/delegates/src/package-manifest.test.ts` — title matches the `>= 1` assertion; the published `files` list includes `OPERATIONS.md`.
- `packages/delegates/README.md`, `packages/delegates/TESTING.md` — the guard blocks only a loaded `pi-subagents`; `-ne` keeps it installed but inactive. README documents the shortcut override.
- `packages/delegates/README.md`, `packages/delegates/OPERATIONS.md` — README keeps install, shortcut, tools, gates and configuration; the log schema and store ownership moved to the operations guide. The README drops the box-drawing glyphs, the session-entry dedupe mechanism, the duplicate test-build and roadmap blocks, and points to the guide instead.
- `packages/delegates/src/presentation/snapshot.ts` — `InspectorRow` carries `parentId`/`childCount`, `GateRow` carries `childRunIds`, child rows carry only their own gates, and counters skip group parents.
- `packages/delegates/src/presentation/overlay.ts` — a group parent is one row; `enter`/`i` opens its indented, selectable children; the global Gates section stays.
- `packages/delegates/src/extension/inspector-command.ts` — a waiting child with one gate routes `a`/`d` to the gate owner run; `hostFor` stores announced gate ids in session metadata and logs a rejected agent message.
- `packages/delegates/src/extension/gate-alerts.ts` — one session-level gate watcher, independent of the inspector activation; it retries until the gate index exists and dedupes through `delegates.gate-alert` entries.
- `packages/delegates/src/extension/gate-alerts.test.ts`, `entry.test.ts` — alerts with the inspector off, after the index first appears, once across a restart, and without duplication while the inspector is active; a throwing `sendMessage` logs `inspector.notify_failed`.
- `packages/tui/src/components/row-list.ts` — a `follows` relation keeps an opened group's children in the window; `overlay.ts` marks each child row with its parent id.
- `packages/delegates/src/presentation/wording.ts` — `gateNotice` and `gateAgentMessage`; parent rows name their child count.
- `packages/delegates/test-support/stub-pi.ts` — `sendMessage` is recorded for the gate-alert test.
- `.qrspi/plans/delegates-introspection.md` — the approved amendments (gitignored, not in `git status`).
- `.changeset/delegates-inspector.md`, `.changeset/house-row-list.md` — the two feature changesets, updated with the shortcut, `took`, enter inspection and the row-list detail span.

## Open questions

- Manual gates (M3): the user will run the script under "Manual gates (M3)" in an interactive Pi session. M3
  stays open until then.
- `skills-lock.json`: left modified by user decision; it is unrelated to this feature.
- The tracker eval failures stay out of scope: they are pre-existing and `evals/data/labels.jsonl` is absent.

## References

- Plan: `.qrspi/plans/delegates-introspection.md` (revision 2, status ready).
- Design: `.qrspi/designs/delegates-introspection.md`.
- Outline: `.qrspi/outlines/delegates-introspection.md`.
- Research: `.qrspi/research/delegates-introspection.md`.
- Prior plan cited by this one: `.qrspi/plans/agent-delegates.md` (not present in this worktree).
- Commits: `460c8f6` (tui row list), `368aa5d` (observations), `369c024` (row identity), `91f6b18` (control wait + wording), `fe89f1b` (inspector service), `83c0350` (strip), `3a37a55` (overlay + actions), `e68c2f8` (command wiring).
- Changesets: `.changeset/delegates-inspector.md`, `.changeset/house-row-list.md`.

## Skills

- `effect-ts` — the fix touches `finish`, fiber interruption, `Deferred`, `Queue` shutdown and `Layer` scope ordering in `inspector.ts`.
- `tdd` — M1 and M2 are test-first changes; the review found several tests that do not prove their claim.
- `planning-workflow` — only if the user chooses to amend the plan's contradictions instead of the code.

## Manual gates (M3)

These need an interactive Pi session. The agent cannot observe overlay geometry, focus restore, or key
delivery, so the gates stay open until the user runs this script. Run from the repository root after the
code fixes land.

1. Prepare the scratch repository and start Pi as described in
   [`packages/delegates/examples/README.md`](../../packages/delegates/examples/README.md), steps 1–2. Load
   `examples/gated.ts`, not the package root: the example registers the gated `vault-scout`, while the package
   presets carry no gates. Ask the model for the fanout launch request in step 3 of that README. The first
   launch should turn the inspector on, so do not type `/delegates` yet. Check the strip above the editor:
   house box labelled `Delegates`, one counter line with `running`, `queued` only when non-zero, `waiting`,
   `gates`, and the `ctrl+space` hint; up to two child lines, oldest first and running before waiting; a
   `+N more` suffix when more are live.
2. Press `ctrl+space` from the chat editor. Check the overlay: 60% width, `minWidth: 44`, 80% max height,
   centred, margin 1; `Runs` and `Gates` headers; the house `→ ` cursor; the pinned footer; the lane and
   omitted lines.
3. Press `enter` (or `i`) on a fanout parent. Check the child rows appear indented and selectable; press
   `enter` on a child and check its detail block opens. Press `enter` on the parent again and check the
   children collapse. The parent's first line keeps the `→` cursor; detail lines are indented under a
   `├`/`│`/`└` rule and carry no arrow. The Gates section stays below the tree.
4. Press `s` on a running child. Check the status line names the target and the row settles on the next
   push without a wait, showing `stopped · took <duration>` and no changing age.
5. Put the cursor on the waiting child, not the gate row, and press `a`. Check the status line names the
   gate and the parent run, the child returns to `running`, and a second `a` on the decided gate renders
   one line with no chat notification. Repeat once by selecting the gate row itself.
6. Press `escape`. Check the overlay closes, focus returns to the chat editor, the strip stays live, and no
   notice appears.
7. Press `ctrl+space` from the editor again. Check the key opens the overlay (delivery), and that
   `/delegates:overlay` also opens it while `/delegates:list` prints the catalogue.
8. Run `/delegates` twice. Check the strip disappears on the second press and the marker writes
   `{ active: false }`.
9. Run `/delegates` to turn the inspector off. Launch the same example fanout again, leave the overlay closed, and do not type
   a prompt. When the gate appears, check one warning notice names the gate and child, and the parent agent
   receives one message that asks you to decide. Check the same gate does not alert twice across repaints, and
   that turning the inspector back on does not repeat the alert.
10. With the inspector on, reload Pi. Check the strip returns without typing, the overlay does not, and a gate
    that already alerted does not alert again.
11. Start a new session and fork one. Check neither shows a strip; reload the fork and check it stays empty.
12. Switch branches with an active marker and with an inactive one. Check the strip follows the branch.
13. With the overlay open, force the runtime down (make the session directory unwritable). Check exactly one warning
    line, both surfaces gone, and no repeat.

Record the observed result for each step. Steps 2, 3, 6, 7, 9–13 are the ones no automated test covers.
