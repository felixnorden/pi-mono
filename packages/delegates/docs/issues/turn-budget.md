# A delegated run's turn budget is one global 40, and nothing tells the agent how to fit a task in it

Status: open. Needed by any task that reads a long guide and then verifies its
own work. Needs a delegates feature branch.

## Summary

`maxTurns` bounds the tool rounds one run takes. `pi-durable` ends a run that
reaches it `unanswered` with reason `turn_limit`, after that round's tools have
run, so the tool results survive. pi-delegates applies one value to every
child, read from `delegates.json`:

- `DEFAULTS.maxTurns = 40` — `src/runtime/config.ts:23`.
- Every child conversation is created with
  `configure({ ...bound.change, maxTurns })` —
  `src/domain/toolkit.ts:322`, reached from
  `src/domain/orchestration/launch.ts:467,511`, `fanout.ts:241` and
  `workflow.ts:269,333`. Children inherit the value.
- No launch request and no agent definition can ask for more: the definition
  fields are `name`, `role`, `prompt`, `model`, `thinkingLevel`, `tools`,
  `cwd`.
- `skills/pi-delegates/SKILL.md` says nothing about turns. Its `Limits` section
  covers store ownership, run caps and restarts.

40 rounds is short for a task that must read two long documents, make dozens of
edits and then verify. The failure is quiet: the run ends `failed` with reason
`turn_limit`, and the child's edits are already in the tree.

## Evidence

One burndown session in a large TypeScript worktree, four launches against the
default 40:

- Three `builder` children, one per package. Each was told to read
  `AGENTS.md`, `node_modules/effect/AGENTS.md` in full and one skill, apply
  5-39 edits, run a cold `tsc`, run the package suite and report. All three
  ended `turn_limit` during verification. All three had already written their
  edits, so the work was recoverable only by reading the tree instead of the
  report.
- One `reviewer` child, reading a 12-file diff, ended `turn_limit` with no
  report at all.
- A narrower retry of the same review (one risk area, at most 12 tool calls,
  no repository reading) answered normally.

The cost is a whole extra parent turn per segment: re-derive state from
`git diff` and cold `tsc` logs because the child never reported.

## Proposal

1. **Raise the default.** `DEFAULTS.maxTurns` from 40 to 120. A run that reads
   two long documents, edits a package and verifies it needs roughly 3x the
   current budget; 40 was sized for a scout.
2. **Let the task choose.** Accept `maxTurns` at three levels and resolve
   first-wins, child before group:

   | Level      | Field                                         | Scope                    |
   | ---------- | --------------------------------------------- | ------------------------ |
   | child      | `agents[i].maxTurns`, `reviewers[i].maxTurns` | that one child           |
   | request    | `maxTurns` on the launch request              | every child of that call |
   | definition | `maxTurns` on the agent definition            | every run of that agent  |
   | config     | `defaults.maxTurns`                           | everything else          |

   Clamp the resolved value to a ceiling so one launch cannot park a lane for an
   hour. The group shape is `{ agent, task, definition }`
   (`src/domain/orchestration/fanout.ts:39-43`) and the group input carries one
   `maxTurns: Schema.Finite` for all of it (`fanout.ts:45`), so the per-child
   field is new in the schema _and_ in the group input; a review request is
   `reviewers: Array<{ agent }>` (`launch.ts:45`) and needs the same addition.
   A resumed child starts its count at 0, so the stored value carries the only
   bound it has.

   The resolved value belongs in the run record (`run-records.ts:124` already
   stores `maxTurns` in the task input) and in `delegate_status`, per child,
   next to `lane` and `agents`. That is the same per-child line that
   `docs/issues/failure-detail.md` wants the failure detail on; land them
   together and the line is written once.

3. **Teach the skill.** A `Turn budget` section in
   `skills/pi-delegates/SKILL.md`, with:
   - one round = one tool round, not one message: a read, a bash call or an
     edit each consume one;
   - sizing: ~1 round per file edit, 3-6 rounds for a long reference document,
     5-10 for a verify-and-report cycle, so 20 edits plus reading plus
     verification is over 40;
   - what to do when a child fails with `turn_limit`: read the tree before
     relaunching, then relaunch only the remaining scope, because the child's
     edits and tool results survive;
   - what to do with the budget: prefer two smaller children over one larger
     one when a task is close to the cap, and never widen a segment to "save a
     launch".

## Open questions

1. Is a per-lane ceiling enough, or should the ceiling also be per definition?
   A `reviewer` with `read` cannot loop on writes, so the same ceiling may be
   too generous there and too tight for a builder.
2. Does the count include the parent's launch round? `pi.live.run.turns` starts
   at 0 per run and an `onYield` continuation starts it over, so a resumed run
   gets a fresh budget. State that in the skill either way.
3. Should a child that ends `turn_limit` be resumable automatically with the
   remaining budget, or must the parent relaunch? A continue resumes on the
   last round's results, which is exactly the missing piece. A resume whose
   child had 60 rounds and used 55 needs either `delegate_control` `resume`
   taking a new `maxTurns` or a record that says the budget restarts.

## Acceptance

- `delegates.json` `defaults.maxTurns` defaults to 120, and an invalid value
  still falls back with one `config.invalid_value` diagnostic.
- A launch request with `maxTurns` runs the child with that value, a definition
  value is overridden by the request, and the resolved value is readable from
  the run record and `delegate_status`.
- A fanout whose children declare 60 and 240 runs each at its own value, and the
  request value fills only the children that declare none. A review does the
  same through `reviewers[i]`.
- The skill's `Turn budget` section names the sizing rule and the recover-from-
  `turn_limit` step.
- A test drives a child to `turn_limit` with a stub host and asserts the run
  record keeps the last round's tool results.
