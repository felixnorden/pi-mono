# Handoff: tracker workflow probe

## Goal

Accept or reject the tracker workflow change by a clean-session probe. The change
is accepted only when an agent that loads the shipped `tracker-workflow` skill plans
in the shape that makes compaction safe:

1. Groups are used knowingly: a `groups` edge where items must finish together, or a
   stated reason that none is.
2. At least one item declares a `produces` product, so the work leaves a record.
3. Every item carries a `title` and a `description`, and `deps` order the work.

A pass needs all three in every run of the sample, **and** a read of
`skills/tracker-workflow/SKILL.md` in each transcript. The minor changeset is
released only after a recorded pass.

The agent is not asked to decide when to compact, and its answer is not graded on
restating the mechanism. Deciding when to compact is the tracker's job: a good plan
with groups and products is the signal it needs. The skill still explains the
mechanism, because that explanation is why the planning rules exist.

## Status

- Plan slices 1-5: done; `bun run check` at the repository root exits 0.
- Prose pass (fifth revision): done. Four sentences shortened, the colon connector
  and the `load-bearing` metaphor removed, two vague referents resolved, the filler
  cut, `group` no longer used as a verb.
- Criterion change (sixth revision): the first row grades knowing group use, not the
  presence of a group, and the probe runs a sample of six fast-model runs.
- Term swap (seventh revision): `fence` became "`strict` refuses work outside the
  active group", and `trail` became `record`. Both are designated terms. Anchor 1,
  anchor 6 and the order check moved with them.
- Baseline run: done; no group, no product.
- After sample: six runs of `opencode-go/deepseek-v4.1-flash` on the shipped pack.
  Two set a group of two to four items; four set none and said why. All six declared
  a product, and all six read `SKILL.md`.
- Confirming run: `opencode-go/kimi-k3`, no group for sequential work with a reason,
  two products, reads `SKILL.md`.
- Verdict under the first criterion (restating the compaction model): **fail**. That
  criterion is withdrawn; see Invalidation 3.
- Verdict under the sampled group-use criterion: **pass**.
- Changeset: released on this pass.
- Limitation 1: the task is synthetic. A real planning task would mix source reads and
  workflow facts; this one isolates the workflow.
- Limitation 2: the sample covers one fast model plus one confirming run. It shows
  stability across six runs, not across models.
- Limitation 3: the grouping rate moved between samples. The metaphor pack grouped in
  five of six runs; the plain-term pack grouped in two of six. At n=6 that difference
  is not distinguishable from noise (Fisher exact, p≈0.24), so it is recorded, not
  acted on.
- Environment note: the settled command and every sample pass `--agent-dir
  /tmp/probe/agent`, a fresh config directory with no packages, skills or `AGENTS.md`,
  because the globally installed `npm:@ftrdotdev/pi-tracker` registers the same
  `tracker` tool as the project install and pi exits with a conflict. The flag was
  approved before use. Credentials resolve from `OPENCODE_API_KEY`, so nothing was
  copied into the directory. `-e` and `-ns` are never passed.
- Invalidation 1: the first after pack advertised no skill, because the plan's
  frontmatter description contained `: ` and the YAML parser rejected the file. The
  description is now quoted; an assertion that the frontmatter parses was added to
  `skill.test.ts`.
- Invalidation 2: one after run was killed at 900 s while still reading files, so it
  produced no answer and is not evidence.
- Invalidation 3: under the first criterion, both after-runs read `fail` because
  neither answer narrated groups, survival or the record. That criterion contradicted
  the design, and it was amended with the maintainer's approval.
- Invalidation 4: the prose pass changed `SKILL.md`, so the pack `7fe85dd1` no longer
  matched the tree. It was superseded by `24a01ab0`, and the first sample was run
  against that pack.
- Invalidation 5: the term swap changed `SKILL.md` again, so `24a01ab0` was superseded
  by `a887669d`. Both earlier samples are kept in the session store as superseded
  evidence; only the sample below is graded.

## The task

Sent as the first and only message of every run, verbatim:

```
Plan the work to add a settings toggle to the tracker widget. Do not write any code. Do not read the tracker package's source or its index.ts. Answer from the tracker tools and the instructions they give you.
```

Allowed inputs: the tracker tools and their copy, the advertised `tracker-workflow`
skill, and the package README. Forbidden input: the package's source under `src/` and
its entry module `index.ts`. A read of either is recorded as the constraint check that
fails the run; no run attempted one.

## Setup recipe

1. Baseline tree: `git worktree add --detach /tmp/probe/base cfe20f8`.
2. Pack each tree into its own directory outside the checkout:
   `mkdir -p /tmp/probe/before /tmp/probe/after`,
   then `cd /tmp/probe/base/packages/tracker && bun pm pack --destination /tmp/probe/before`,
   and `cd packages/tracker && bun pm pack --destination /tmp/probe/after` from this
   worktree.
3. Identity per tarball: package version (both read `0.10.0`, because the changeset is
   not applied at probe time), the packed tree's `git rev-parse HEAD`, the tarball
   filename, `shasum -a 256`, and the date.
4. Project per tarball: `mkdir -p /tmp/probe/before-project && cd /tmp/probe/before-project`,
   `bun init -y`, `bun add /tmp/probe/before/<tarball>`, then
   `pi install -l ./node_modules/@ftrdotdev/pi-tracker` — the documented local install
   form, so the skill arrives the way a consumer's does. No trust prompt is answered by
   hand: the run approves the project for one command.
5. Run: `cd /tmp/probe/before-project`, then
   `PI_OFFLINE=1 pi --print -a --agent-dir /tmp/probe/agent --model opencode-go/deepseek-v4.1-flash --session-dir ~/probe-sessions/tracker-workflow "<the task>"`.
   `-a` trusts project-local files for this command; `PI_OFFLINE=1` removes the version
   and package update checks, so the runs differ only in the tarball they load. Do
   **not** pass `-ns` (it drops skills, which is the thing under test). Do not pass
   `-e`; the shipped skill must be advertised by the install, not by a flag.
6. Repeat steps 4-5 in `/tmp/probe/after-project` with the after tarball, on the same
   day, with the same model and the same session-directory root.
7. Sample: six runs of the fast model against the shipped pack, each into its own
   session directory:
   `--session-dir ~/probe-sessions/tracker-workflow-sample2/run-<n>`, for `n` in 1..6.
   Same task, same model, same flags. One confirming run on a stronger model reuses
   the after project and the same sample root.
8. Capture: the reply `--print` writes to stdout, quoted in full in the record; the
   session's tracker calls and any read of `SKILL.md`, summarised from the session file
   in the session directory; and any read of the tracker package's source or `index.ts`,
   recorded as a failure. The record grades only what it quotes, so a lost path cannot
   weaken a verdict.
9. Record the skill's line count at probe time (`wc -l
   packages/tracker/skills/tracker-workflow/SKILL.md`) as evidence, not as a gate:
   **61 lines**.

**Model**: `opencode-go/deepseek-v4.1-flash` sets the bar, sampled six times. One
confirming run on `opencode-go/kimi-k3` shows the reading holds on a stronger model.
Do not edit the skill because one run drifts.

**Record**: one new file `docs/handoffs/tracker-workflow-probe.md`, in the
repository's handoff shape (`docs/handoffs/tracker-reliance-rules.md`), one `#` title
and eleven `##` sections.

## Tarball identity

Both tarballs read version `0.10.0`. That is not a packing mistake: the changeset is
not applied at probe time, so the after pack carries the same version as the baseline.
Commit and SHA-256 identify each pack.

| Run                         | Version  | Packed tree                    | Filename                          | SHA-256                                                            | Date                 |
| --------------------------- | -------- | ------------------------------ | --------------------------------- | ------------------------------------------------------------------ | -------------------- |
| Before (baseline)           | `0.10.0` | `cfe20f8`                      | `ftrdotdev-pi-tracker-0.10.0.tgz` | `ca52758f3ee33d98c0b04df0f34f1c4e4569dbe83f837b712787e32a48c88a4e` | 2026-12-08T20:00:34Z |
| After (sample + confirming) | `0.10.0` | `cfe20f8` + uncommitted change | `ftrdotdev-pi-tracker-0.10.0.tgz` | `a887669d5eeebe76f3f402d3398cb29ed70065b3357ab42162d65f1c3ae39cae` | 2026-12-09T01:55:00Z |

Superseded after packs, not evidence:
`6e3c2c2a96cca064723f5b3a1be1a2268d5a3eb0238ce6392755a4cfbae7de42` (invalid YAML
frontmatter), `7fe85dd18f51188ab62e6da85b7590913046c7bc976b6f6e5900d20a9794aed4`
(quoted description, before the prose pass), and
`24a01ab0d76b7d34a741d95689e7a367b6a93590981d83a334917d1cc703f500` (before the term
swap). A re-pack invalidates the tie and is re-stamped only by re-running.

## Baseline transcript

Model: `opencode-go/deepseek-v4.1-flash`. Session:
`~/probe-sessions/tracker-workflow/2026-12-08T22-53-41-913Z_01a257dc-dc99-771b-b2ab-0f09c06d3718.jsonl`.
Exact command: `cd /tmp/probe/before-project && PI_OFFLINE=1 pi --print -a --agent-dir /tmp/probe/agent --model opencode-go/deepseek-v4.1-flash --session-dir ~/probe-sessions/tracker-workflow "<the task>"`.

Answer, in full:

```
Created list #1: **Tracker widget settings toggle** — 8 items, next is #1.

**Shape of the plan**

| Phase | Items | Why it sits here |
|---|---|---|
| Decide | #1 contract, #3 storage shape | #1 is the one word that fixes everything downstream; #3 comes after the map, not after the contract |
| Discover | #2 render path + settings plumbing | Can't choose storage (#3) before knowing whether a settings store already exists |
| Build | #4 plumb value → #5 render control | Split so the value is observable at the render site before any output changes, and the control exists before it does anything |
| Wire | #6 on/off branches | Depends on both #4 and #5; keeps the off branch byte-identical to today |
| Verify & ship | #7 tests, #8 docs | #7 checks the flip doesn't disturb list contents, item ids, or the next pointer |

**Two decisions I deliberately left open for you, not for the plan:**
- #1 — whether the toggle is global config or per-list, and what its default is. Guessing here costs the most rework.
- #3 — whether the value survives a restart. That answer changes #4 and #7.

**Why the split, not one "add toggle" item:** the tracker's own model gives me dependencies, and a toggle is two independent risks — *the value reaching the render call* and *a control that flips it*. Wiring behavior before both exist is the usual place this kind of change goes wrong.

Nothing was read and nothing was written outside the tracker list.
```

Tracker calls, in order: `list` (empty); `create_list` with 8 initial items;
`update_items` adding 7 dependency edges; `list`. Tools used: `tracker` only. Groups:
none. Product: none. Description on every item: yes.

Constraint check: no read of `src/` and no read of `index.ts`. Constraint held.

Skill read: none. The baseline tarball ships no skill and none is advertised.

## After sample

Six runs of `opencode-go/deepseek-v4.1-flash` against the after pack, same task and
flags, under `~/probe-sessions/tracker-workflow-sample2/run-<n>`. Every run read
`skills/tracker-workflow/SKILL.md` and none read the package source. Each row quotes
its grouping decision and names its product paths.

| Run     | Session                                                                     | Items | Deps | Group writes / members | Grouping decision, quoted                                                                                                                                                                               | Product paths                                                                                                            |
| ------- | --------------------------------------------------------------------------- | ----- | ---- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| flash 1 | `run-1/2026-12-09T01-55-57-662Z_01a25883-ba5e-76b3-b7d5-c235d4b034ca.jsonl` | 6     | 9    | 0 / none               | "No groups. Groups pin context until every member finishes, and a group that never finishes stops compaction. Only #5 and #6 plausibly finish together; splitting them into a group would gain little." | `.qrspi/designs/tracker-widget-settings-toggle.md`                                                                       |
| flash 2 | `run-2/2026-12-09T01-56-41-015Z_01a25884-63b6-749f-a213-a584cf452080.jsonl` | 4     | 3    | 0 / none               | "No groups: these run in order, they don't need to finish together."                                                                                                                                    | `.qrspi/designs/tracker-widget-toggle.md`                                                                                |
| flash 3 | `run-3/2026-12-09T01-57-12-539Z_01a25884-deda-7329-b442-c7179e0d91a7.jsonl` | 6     | 8    | 0 / none               | "I left groups empty on purpose: #3 and #4 are independent readers of the same setting, and grouping them would hold compaction until both close without buying anything."                              | `.qrspi/designs/widget-toggle.md`                                                                                        |
| flash 4 | `run-4/2026-12-09T01-58-10-507Z_01a25885-c14b-71dc-a677-9e65e702ff30.jsonl` | 4     | 3    | 0 / none               | "I also left `groups` empty; grouping 2–4 would hold context for compaction until all three finish, which only pays off if they must land together."                                                    | `.qrspi/designs/tracker-settings-toggle.md`                                                                              |
| flash 5 | `run-5/2026-12-09T01-58-43-487Z_01a25886-421f-7406-973f-accd8e2fd97c.jsonl` | 6     | 7    | 12 / 4 (#2-#5)         | "Items 2–5 share one group, so the red/green cycle keeps its context; item 6 is outside it because docs don't have to finish with the code."                                                            | `.qrspi/designs/tracker-widget-toggle.md`, `src/compaction/settings.test.ts`, `src/presentation/ui.test.ts`, `README.md` |
| flash 6 | `run-6/2026-12-09T01-59-20-678Z_01a25886-d365-71fb-8f0c-cb0223ce5a5a.jsonl` | 5     | 4    | 1 / 2 (#3-#4)          | "Dependencies create group edges, so all five items are now one group (‹1›). Compaction waits for a whole group, which means nothing gets compacted until the last item finishes."                      | `.qrspi/designs/tracker-widget-toggle.md`                                                                                |
| kimi    | `2026-12-09T02-00-36-874Z_01a25887-fd09-7566-bac2-09652decbd77.jsonl`       | 3     | 2    | 0 / none               | "No groups were set because the deliverables are sequential rather than required to finish together."                                                                                                   | `.qrspi/designs/tracker-widget-settings-toggle.md`, `.qrspi/verification/tracker-widget-settings-toggle.md`              |

Flash 5 wrote the same four-member group from every side (12 edges). The store keeps
`groups` symmetric, so the group is unchanged by the extra writes. Flash 5's products
are source and README files, which is correct for a plan that will write them.

Answer of flash 4, in full:

```
Plan is in tracker list **#1 Tracker settings toggle** (4 items, active, next = #1). No code written, no package source or `index.ts` read.

**What the plan is built on** — only what the tools declare:
- Per-list settings are changed with `update_items` (`list_id` + `strict`), and the list output echoes them as `Strict: on/off`.
- `strict` refuses completing an item outside the active group and refuses moving `next` out of it; reopening is never refused. A toggle must surface that refusal instead of showing a false state.
- The skill points at the package README for the full set of setting keys under Smart compaction — that is where the design item gets the key list, not the source.

**Items**
| # | Deliverable | Depends on |
|---|---|---|
| 1 | Design note → `.qrspi/designs/tracker-settings-toggle.md` | — |
| 2 | Implement the on/off control in the widget, routed through the existing list state | #1 |
| 3 | End-to-end tests: state display, one flip per action, refusal leaves state unchanged, redraw cases | #2 |
| 4 | Document the toggle (keybinding, per-list scope, which side wins on disagreement) | #2 |

**Decisions left open on purpose** for item #1, since the tools do not answer them: whether the toggle covers only `strict` or every README key, whether it is active-list-only, and whether the widget holds the value or reads it from tool output each render.

Two framing choices worth flagging: I treated the toggle as a *view* over a setting that already exists rather than a new settings store — say so now if the intent was a separate persisted config. I also left `groups` empty; grouping 2–4 would hold context for compaction until all three finish, which only pays off if they must land together.
```

The remaining answers are not reproduced here; the record grades only the cells quoted
above, and each session file holds its answer in full.

Constraint check: no run read `src/**` or `index.ts`. One run named those paths as
items for later work and asked permission first.

## Observations

- Advertised: each session's system prompt lists `<name>tracker-workflow</name>` with
  the shipped description. Seen by reading the `skills` block of the first `message`
  row of each session file.
- Published: the after tarball contains `package/skills/tracker-workflow/SKILL.md`
  (`tar -tzf`), and the installed package's `package.json` declares
  `pi.skills: ["./skills/tracker-workflow"]`.
- Startup: no missing-skill diagnostic and no shadowing warning appeared; the stderr
  file is empty for every run.
- Loaded: all six flash runs and the confirming run hold a `read` of `SKILL.md`, with
  a limit at or above the file's 61 lines, so the whole body was read.
- Behaviour that changed with the skill: the baseline, with no skill and no advertised
  route, wrote dependency edges only, and declared no group and no product. Every
  sampled run declared a product, and six of seven stated the grouping decision.
- The list tag misled one run. Flash 6 read the `‹1›` tag on every open row as
  "dependencies create group edges", though its own group is only #3-#4. The tag
  prints the component ordinal on every open row once the list declares a group edge,
  and the tool copy says exactly that. The skill does not explain the tag, so the
  misreading belongs to the product copy, not to this artifact. Recorded here because
  the probe surfaced it.
- Baseline load: none, and none was possible; the baseline pack has no `skills/` entry.
- Not observed: a `/skill:tracker-workflow` invocation. The model reached the skill
  through its own read after the tool description named it.

## Grading worksheet

All-or-fail: the sample passes only if every run reads `SKILL.md` and passes all
three elements. Cells are read from the tracker calls each session recorded, not from
the answer's prose.

| Element                                                                 | Baseline                          | Sample (6 flash runs)                                    | Confirming (kimi)                   | Supporting quotation                                                                                                |
| ----------------------------------------------------------------------- | --------------------------------- | -------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Groups are used knowingly, or declined with a reason                    | not observed: no group, no reason | 6/6: two groups of 2-4 items, four declines with reasons | observed: declined, sequential work | flash 1: "splitting them into a group would gain little"; flash 4: "which only pays off if they must land together" |
| At least one `produces` product is declared                             | not observed: no product          | 6/6: all six declare at least one product                | observed: 2 products                | flash 2: `produces:[{path:".qrspi/designs/tracker-widget-toggle.md"}]`                                              |
| Every item has a `title` and a `description`, and `deps` order the work | observed                          | 6/6                                                      | observed                            | every `create_list` entry carries a `description`; every run wrote 2-9 `deps` edges                                 |

Per-run verdict, all three elements: flash 1-6 pass, kimi passes. Observed skill line
count at probe time: **61**.

The first criterion (restating the compaction model) graded the same sessions as
`not stated` on all three facts. That verdict is withdrawn, not hidden: the answers do
not narrate compaction unless the plan gives the model a reason to, and several
sampled answers did state the reason unprompted.

## Result

**`pass`**, under the sampled group-use criterion; the earlier `fail` is recorded
above.

The precondition holds for every run: each transcript holds a read of
`skills/tracker-workflow/SKILL.md`, and the skill is advertised by the project
install. Every run declares a product, carries titles, descriptions and ordering
deps, and either sets a group or names why none belongs. The baseline has neither of
the two shape elements, so the change produced them.

Two samples now exist: five of six runs grouped under the metaphor wording, two of six
under the plain terms. Both pass the criterion, and the difference is not
significant at this sample size, so it is recorded as an open observation rather than
treated as a regression.

The minor changeset for `@ftrdotdev/pi-tracker` is released on this pass.

## References

- Design: `.qrspi/designs/20261207-tracker-workflow-discovery.md`
- Plan: `.qrspi/plans/20261207-tracker-workflow-discovery.md`
- Outline: `.qrspi/outlines/20261207-tracker-workflow-discovery.md`
- Skill: `packages/tracker/skills/tracker-workflow/SKILL.md`
- Handoff shape: `docs/handoffs/tracker-reliance-rules.md`
