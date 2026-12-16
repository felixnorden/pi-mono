# pi-tracker

pi-tracker is an extension for Pi. It manages todolists in your session.

![The tracker widget above the editor: a bordered box titled TrackerWidgetFix (0/3) with three items, two of them blocked, then the editor and the pi footer](https://raw.githubusercontent.com/felixnorden/pi-mono/main/docs/images/pi-tracker.png)

The widget above the editor shows the active list: counts in the border, one
line per item, and a dimmed description line when the item carries one.

## Words

Every word in this README, in the tool's text, and in the UI means one thing.

| Word       | Meaning                                                                                                   |
| ---------- | --------------------------------------------------------------------------------------------------------- |
| item       | one line of work: title, optional description, references, products, dependencies                         |
| list       | a named set of items                                                                                      |
| dependency | an item that must be done first                                                                           |
| reference  | a file, symbol, or decision the item must read after the work it depends on                               |
| product    | a document the item will write                                                                            |
| group      | the items connected by dependencies and group edges; the unit of strictness and summarisation             |
| next       | the item the tracker points at; you set it, or the tracker moves it when the item completes or is blocked |
| strict     | a list mode that refuses work outside the active group                                                    |
| ready      | an open item whose dependencies are all done                                                              |
| blocked    | an open item that still waits for a dependency                                                            |
| done       | a finished item                                                                                           |
| item id    | the item's number within its list, written `#2`; `Work:2` is still accepted                               |
| list id    | the list's stable number, written `[2]` and passed as `list_id`                                           |

## Features

- Create and delete todolists.
- Add, update, and remove items in a todolist.
- Give an item a short title, a longer description, and optional references and products.
- Mark an item as complete or incomplete.
- Give an item dependencies, so work happens in order.
- Give an item references and products, so the next step survives compaction.
- Set the next item, or follow the one the tracker picks.
- Switch a list to strict, so work stays inside the active group.
- Persist todolists with the session.
- Show the active todolist in a widget above the editor.
- Start Pi's compaction when a completed item's detail is no longer needed.

## How it works

pi-tracker stores its state in an Effect service. It writes a snapshot to the
session after every change. It restores the state when the session resumes.

The snapshot does not enter the LLM context.

## Usage

### The tracker tool

Ask Pi to manage your todolists. Pi calls the `tracker` tool. The tool
supports these actions:

| Action         | Purpose                                   | Parameters                                               |
| -------------- | ----------------------------------------- | -------------------------------------------------------- |
| `list`         | Show all lists and items                  | None                                                     |
| `create_list`  | Create a list (becomes active by default) | `name`, `initial_items?`, `activate?`                    |
| `delete_list`  | Delete a list                             | `list_id`                                                |
| `set_active`   | Set or clear the active list              | `list_id` (optional)                                     |
| `add_items`    | Add one or more items                     | `list_id`, `items` (array of item objects)               |
| `update_items` | Update one or more items                  | `item_id` + fields, or `list_id` + `items` and/or `next` |
| `remove_item`  | Remove an item                            | `item_id`                                                |

`create_list` accepts `initial_items` to create the list with its first
items in one call, so the list and its items are created atomically. Every
item is an object `{title, description?, refs?, produces?, deps?, groups?}`, and
`add_items` takes the same objects in its `items` array, so an item is
always written the same way. A title is one short action line, at most 200
characters; put the longer detail in `description`.

Item ids are `listName:id`, as the `list` action shows them (e.g. `Work:2`).
An id is permanent: it is stored on the item, it is unique within its list,
and it is never reused. Removing an item leaves a gap in the numbering
instead of shifting the items after it, so a reference you already hold stays
valid. `update_items` accepts one item (`item_id` with optional
`title`/`description`/`refs`/`produces`/`done`/`deps`/`groups`) or several items in one
list: `list_id` plus an `items`
array (`[{item_id, title?, description?, refs?, produces?, done?, deps?, groups?}, ...]`),
mirroring `add_items`' `list_id + items` shape, so one call stays within a
single list. Add `next` to a `list_id` call to set the item to work on next,
alone or beside the item changes. Creating a list makes it the active list
(the widget switches to it); pass `activate: false` to keep the current
active list.

The tool validates every call and returns an error that names exactly what to
fix: each action accepts only its own parameters, required fields are
enforced, and the two `update_items` forms never mix. Read the error and retry
with corrected parameters. Not-found errors also list the available ids.
`update_items` also appends a reminder when one call marks two or more items
done and leaves no open items behind: the working rhythm is to mark each item
done in the same turn it completes, never all at the end.

Example prompt:

> Create a list called "Work" and add "write plan" to it.

Call `set_active` without `list_id` to deselect. The widget hides when no
list is active.

### Titles, descriptions, references, and products

Every item has a required `title`: one short action line, at most 200
characters. An item may also carry a `description` with the longer detail. The
widget shows the title, with the description dimmed on the line below; the
`/tracker` items pane shows the full description.

An item may carry two optional lists:

- `refs`: what the item must read after the completed work. Each entry is
  `{kind: "path", path, symbol?, span?}` or `{kind: "decision", topic}`.
- `produces`: every document the item will write. Each entry is `{path}`.

References and products tell the tracker what the next step needs. At the
point where one group of work closes, the tracker resolves a reference path
against disk. If the detail is readable there, the rule table can compact the
completed work and keep the next step moving without a classifier call. After
a session restore there is no tool footprint, so references resolve as
unresolved and only products check disk.

### Dependencies and readiness

An item can wait for other items. Pass `deps` on the item object when you
create it, or through `update_items`, as a list of `listName:id` references to
items in the same list. `deps` replaces the whole dependency set, so pass `[]`
to clear it. The result names the set before and after whenever the two
differ, so a dependency the call dropped does not disappear silently.

Dependencies must not form a cycle. A dependency must exist, it must be in
the same list, and it must not close a cycle. A call that would close one is
rejected, and the error names the cycle path (e.g. `Work:1 → Work:2 → Work:1`).

Two rules gate mutations:

- You can only complete an item after every dependency is done. Completing a
  blocked item fails, and the error names the blockers. Reopening is never
  blocked, so you can always repair a mistake.
- You cannot remove an item that other items depend on. The error names the
  dependents.

Reopening does not cascade. If you reopen a dependency whose dependents are
already done, those dependents stay done and the result adds a note that they
are now done but blocked. Giving a done item an open dependency produces the
same state and the same note, because a dependency edit would otherwise leave
the item silently unsatisfied. The `list` action marks such a row with
`(waiting on #1)`: the item is finished, so it is not called blocked.

Readiness is derived on every read, never stored. The `list` action marks each
blocked item, and it ends every list that has dependencies with a `Ready now`
line. A list with no `blocked by` note has nothing blocked, so an edge-free
list is not silent about readiness: it simply has nothing to report, and it
keeps the output it had before dependencies existed. A dependency reference
that does not resolve counts as a blocker, so a hand-edited snapshot cannot
silently unblock work.

An `update_items` call with several items applies them in order, so it
behaves like the same calls in sequence: one call can complete a chain, and a
completion that comes before its blocker in the array is refused.

Items render in a stable dependency order: a dependency comes before the items
that wait for it. A list with no dependencies keeps its stored order. The
stored order itself never changes; only the display order does. The `list`
action, the widget, and the `/tracker` items pane all use that order.

### Working through a list

The intended rhythm: break multi-step work into items up front (one item per
deliverable), work through them one at a time, and mark each done as it
completes. The list in the widget always shows current progress. The agent
reads it with `list` before starting and after finishing, and updates an item's
title or description with `update_items` when scope changes.

Failed calls are recoverable: the tool's errors say what to fix, and
not-found errors name the available ids. The agent corrects the call and
retries in the same turn instead of repeating the same failing call.

### The /tracker command

Open `/tracker` to manage lists interactively.

While the cursor moves over the lists, the items pane below previews the
focused list. `enter` commits it as the active list and opens the items
pane for editing.

| Key     | Action                                 |
| ------- | -------------------------------------- |
| `tab`   | Switch between the lists and the items |
| `↑` `↓` | Move the cursor                        |
| `←` `→` | Switch panes                           |
| `j` `k` | Move the cursor (vim on)               |
| `h` `l` | Switch panes (vim on)                  |
| `enter` | Select a list and open its items       |
| `space` | Toggle the active list                 |
| `n`     | Create a list                          |
| `d`     | Delete a list                          |
| `a`     | Add an item                            |
| `x`     | Toggle an item complete or incomplete  |
| `e`     | Edit the item title                    |
| `r`     | Remove an item                         |
| `m`     | Move next to the selected item         |
| `esc`   | Close the view                         |

The `j` `k` `h` `l` keys are the vim navigation motions, and they are live
only when `vim` is on in the shared `tui.json`. The overlay reads that toggle
when it opens and shows the vim keys in its help line only when they are
active. Arrows always work.

The items pane names the list's mode (`Strict: on` or `Strict: off`) in its
header, and `m` moves next to the row under the cursor. A refusal shows in the
overlay's error line.

### The widget

The widget shows the active list above the editor. It appears when a list is
active. It hides when no list is active.

The widget has a rounded border. The border uses the theme's `border` color.

When the list holds more items than the widget can show, the widget keeps the
first item, the current item (the one the tracker points at), and the last
item visible, then fills the remaining rows around the current item. Items
outside that window collapse into a `⋮` row. The `⋮` row appears only when
items are hidden between the visible rows. The border label still shows the
done and total counts.

Each item line starts with one state glyph:

| Glyph | Meaning                                                               |
| ----- | --------------------------------------------------------------------- |
| `✓`   | Done.                                                                 |
| `●`   | The current item: the one the tracker points at, in the accent color. |
| `○`   | Another open item that is ready.                                      |
| `⊘`   | An open item that waits for an unfinished dependency.                 |

The current row also says how the tracker got there: `(set)` when you chose
the item, and `(auto)` when the tracker moved on. The current item is
authoritative: it is the item you set, or the first ready one after that item
completed. The widget window stays centred on it.

When a list declares a group edge, the group's members carry a bar between the
glyph and the title. `╭1` marks the first member, `╰1` the last, and `│1` the
members between. A row outside every group shows blank columns. The corners
mark the true first and last member, so a window that hides one end still shows
the bar. The number is the component ordinal: the same one a strict refusal
names. The `list` action prints it as `‹1›` on every open row of a grouped list,
member or not, so a tag does not mean membership. A component with no group
still takes a number, so the bars can skip from 1 to 3. A list with no group
edge shows neither a bar nor a tag. The `/tracker` items pane draws the same
bar.

The glyph field is two columns wide for every glyph and the gutter adds its own
columns, so the text stays flush.
The widget and the `list` action show the same derived order and the same
readiness, so the two surfaces never disagree. The glyph is the widget's whole
report of an item's state, so a done item whose dependency was reopened keeps
the `✓` there; the `(waiting on ...)` note appears in the `list` output and the
`/tracker` items pane, which have room for it.

### Smart compaction

When you complete an item in the active list, pi-tracker decides whether the
**ready items** need the completed work. It decides at the end of the turn that
completed the item, with the run's settle boundary as the fallback. A measured
rule row runs first. When an accepted row fires, it decides every ready item on
its own. Every other row reports its name and hands the ready items to the
classifier, which judges up to `maxCandidates` entries, dependents first. Each
candidate gets one two-label choice question: `needs-context` or `stands-alone`.
The answer carries a probability and a `confidence`. When no ready item needs
the detail, pi-tracker starts Pi's compaction when the item's work closes and
then resumes the session with a pointer to the next ready item. Immediately
before it starts that compaction, it posts one `tracker: smart compaction` info
notice.

The feature reads nine keys from `tui.json`, under `smartCompaction`:

| Key                                | Type             | Default  | Meaning                                                                                                              |
| ---------------------------------- | ---------------- | -------- | -------------------------------------------------------------------------------------------------------------------- |
| `enabled`                          | boolean          | `true`   | Turn smart compaction on or off.                                                                                     |
| `classifier`                       | string or null   | `null`   | A `provider/modelId` classifier. `null` uses the preference order: Clef Flash, then TypeSafe Jev, then OpenCode Jev. |
| `needsContextProbabilityThreshold` | number in (0, 1) | `0.5`    | The `needs-context` probability at or above which the context is kept.                                               |
| `minAnswerConfidence`              | number in (0, 1) | `0.5`    | The answer's self-reported confidence below which the context is kept.                                               |
| `maxCandidates`                    | integer 1..20    | `8`      | The cap on the ready items one classification judges, and on a closed chunk it may summarise.                        |
| `minContextTokens`                 | positive integer | `100000` | The token cap for the compaction minimum.                                                                            |
| `minContextFraction`               | number in (0, 1) | `0.2`    | The window fraction for the compaction minimum.                                                                      |
| `nudgeContextTokens`               | positive integer | `450000` | The token cap for the context warning.                                                                               |
| `nudgeContextFraction`             | number in (0, 1) | `0.7`    | The window fraction for the context warning.                                                                         |

The four threshold keys place the run's context in one band. Each threshold
is the smaller of its token cap and its fraction of the model's window, so a
large window never lifts a token cap and a small window lowers both. Below the
compaction minimum nothing compacts, whatever a rule or the classifier says.
The context warning marks the band where the agent gets one message and the
user one notice, and nothing compacts. A missing or non-positive window, a
missing token count, or a warning threshold below the compaction minimum reads
as unknown: nothing compacts and nothing warns. The reported percentage is
never read; the decision compares token counts only. The `/settings` command's
Compaction tab edits the same nine keys.

`needsContextProbabilityThreshold` is the probability knob: raise it to compact
more often, lower it to keep context more often. It cuts on the probability the
classifier assigns to `needs-context`, not on its confidence. `minAnswerConfidence`
is a separate guard on the answer's self-reported confidence: when the model is
less confident than the floor, pi-tracker keeps the context. This guard only
adds keeping, so it can never cause a premature compaction. Both keys still
accept their pre-rename names (`keepContextThreshold`, `keepContextMinConfidence`)
as aliases; the current key wins when both are present. `maxCandidates` bounds the
classifier input; when more items are ready than the cap, the first
`maxCandidates` are judged, dependents first. The same cap bounds a closed chunk:
a finished group with more members is never partly summarised, so the context is
kept and the notice reports the member count and the cap.

A value outside the range in the table falls back to the default. The feature
fails open. A disabled feature, no credential-available classifier, a classifier
error or timeout, an aborted run, or a list with no ready item keeps the full
context. The classifier input is the item list only. The transcript never leaves
the session. An unaccepted rule row abstains, so it never compacts on its own.

The rule table lives in `src/compaction/rules.ts`. Only rows in
`ACCEPTED_RULES` compact on their own. A row enters that set only when the eval
gate accepts it on labeled decisions: at least 10 labeled firings, at least 95%
agreement, above the pass base rate, in at least two passes. Every decision on
an item with declarations records the fired row and the resolved states as a
`tracker/reliance-decision` session entry, which the eval reads back.
`bun run eval:rules` prints the tables and the gate.

The `/tui` command edits all nine on a **Compaction** tab: `Smart compaction`
(toggle), `Compaction classifier` (picker), `Needs-context probability`,
`Minimum answer confidence`, `Compaction minimum (tokens)`, `Compaction minimum
(window fraction)`, `Context warning (tokens)`,
`Context warning (window fraction)` and `Max items judged` (`+` and `-` adjust the numeric rows). The
Compaction tab appears only while the tracker extension is loaded.

To plan work with the tracker, read [the tracker workflow skill](https://github.com/felixnorden/pi-mono/blob/main/packages/tracker/skills/tracker-workflow/SKILL.md).

## Persistence

The state lives in the session file. Pi writes a snapshot after every change.
The state restores on resume, fork, and tree navigation. Changes are applied
and written in order, and each result reports the state its own call produced
instead of a value another surface cached.

A snapshot saved before item ids existed loads with each item id equal to its
position, so references in that format still resolve. A snapshot written before
the title/description split loads with the first line as the title and the rest
as the description.

## Installation

Install from npm:

```bash
pi install npm:@ftrdotdev/pi-tracker
```

From git or a local checkout:

```bash
pi install git:github.com/felixnorden/pi-mono
pi install ./path/to/pi-mono/packages/tracker
```

To try the package without installing it, use `-e` (temporary, current run
only):

```bash
pi -e npm:@ftrdotdev/pi-tracker
```

Registration lives in `package.json` under the `pi` field:

```json
"pi": {
  "extensions": ["./index.ts"]
}
```

## Development

| Command                         | Purpose                                                       |
| ------------------------------- | ------------------------------------------------------------- |
| `bun run test`                  | Run the test suite (vitest + @effect/vitest)                  |
| `bun run test:watch`            | Run the test suite in watch mode                              |
| `bun run typecheck`             | Type check with `tsc --noEmit`                                |
| `bun run lint`                  | Lint with oxlint                                              |
| `bun run eval:harvest`          | Harvest the frozen legacy corpus from local sessions          |
| `bun run eval:harvest:declared` | Harvest only declared-format cases into `evals/data/v3`       |
| `bun run eval:facts`            | Freeze the declared facts and print the pre-flight verdict    |
| `bun run eval:sample`           | Draw the seeded, quota-based label sample                     |
| `bun run eval:review`           | Render the corpus as a markdown review pack                   |
| `bun run eval:label`            | Label the sample in a terminal                                |
| `bun run eval:audit`            | Replay sampled facts against today's disk                     |
| `bun run eval:rules`            | Print the rule tables and the promotion gate                  |
| `bun run eval:promote`          | Add a measured row to `ACCEPTED_RULES` (declared corpus only) |
| `bun run eval:answers`          | Freeze classifier answers for the sampled heads               |
| `bun run eval:score`            | Score a frozen answer file against the labels                 |
| `bun run eval:freeze`           | Freeze the labeled corpus and write `report.md`               |

### Eval corpora

There are two corpora, and they measure different populations.

- `evals/data` is frozen. It holds 1,446 legacy cases and 1,385 labels in three
  timestamp passes (`pass1`, `pass2`, `pass3`). It never measured a declared
  row, so `eval:rules --out evals/data` checks only that the frozen floor
  (`names-batch-output`, `no-visible-link`) is still accepted and names any rule
  this corpus never measured. Do not re-harvest it.
- `evals/data/v3` is the declared corpus. A case is declared when its raw
  snapshot holds any item with a `description`, `refs`, or `produces` key. The
  gate scores one candidate per decision: the **declared head**, the head
  candidate that carries at least one `refs` or `produces` entry. A head with a
  description only is a control. The gate measures each row against the control
  subset, in two explicit passes (`v3-a`, `v3-b`), and prints `base: thin (n)`
  below 30 controls.

Run the declared pipeline in order:

```bash
bun run eval:harvest:declared --out evals/data/v3 --evidence evals/data/v3-evidence
bun run eval:facts --out evals/data/v3 --evidence evals/data/v3-evidence
bun run eval:sample --out evals/data/v3 --seed 7 --evidence evals/data/v3-evidence
bun run eval:label --out evals/data/v3 --pilot
bun run eval:label --out evals/data/v3 --pass v3-a
bun run eval:label --out evals/data/v3 --pass v3-b
bun run eval:audit --out evals/data/v3 --seed 7 --evidence evals/data/v3-evidence
bun run eval:rules --out evals/data/v3 --evidence evals/data/v3-evidence
bun run eval:freeze --out evals/data/v3 --evidence evals/data/v3-evidence
bun run eval:freeze --out evals/data/v3 --evidence evals/data/v3-evidence --report
```

The pilot sitting labels the 20 pilot cases as ordinary `pilot`-pass labels.
Each later sitting opens with ten blind repeats of them, written with
`pilot: true` and excluded from the gate; self-agreement below 90% discards the
sitting. The pilot never enters the gate.

`eval:facts` ends with the pre-flight verdict. When no behavior-changing row can
reach 10 firings per pass it prints `STOP:` and exits non-zero, so the label run
never starts against a corpus that cannot promote.

#### The stored case

`cases.jsonl` holds one case per classifier decision. The shape is in
`evals/case-file.ts`; the fields the replay needs are:

| Field                          | Meaning                                                                                          |
| ------------------------------ | ------------------------------------------------------------------------------------------------ |
| `groups` (on each stored item) | The item's group partners, as authored.                                                          |
| `markerId` (on the list)       | The list's stored next marker id.                                                                |
| `strict` (on the list)         | The list's strict mode.                                                                          |
| `marker`                       | The effective marker's ref at the decision.                                                      |
| `justCompleted`                | The batch's item refs, in batch order.                                                           |
| `chunk` (on each candidate)    | The next chunk: `{ name, members, remaining, ordinal }`.                                         |
| `boundary`                     | The boundary gate's outcome: `floor-veto`, `mid-component`, `proven`, `unproven` or `truncated`. |

The harvest stores only the classifier path, so a written case always carries
`boundary: "unproven"`. The other four outcomes never asked the classifier, so a
case for them has no questions to replay or label. The stored type accepts all
five, so a future corpus can carry them.

This round the new chunk questions are unlabeled. No rule promotes or drops on
them, and `ACCEPTED_RULES` stays byte-identical. Labeling and promotion are the
named follow-up: `bun run eval:label` until no question is unlabeled, then
`bun run eval:promote` (dry run first, `--write` only after the measured set has
been read). The gate requirements do not change: 10 or more labeled firings,
95% agreement, above the pass base rate, in at least two passes.

The harvest reads local sessions only. A worktree with no session written by
this build harvests zero cases and `eval:sample` refuses; the first machine with
such sessions fills the corpus. `evals/harvest.test.ts` proves the pipeline on
the checked-in synthetic session: one `unproven` case with a next-chunk digest
that replays exactly.

`eval:promote --out evals/data/v3` is additive: it writes the union of the
frozen old floor and the previous accepted set, minus any row named by an explicit
`--remove`, minus any row two audit mismatches block. It refuses any corpus whose
manifest is not the declared format. An abstain row is reported, never promoted.

`evals/data/v3-evidence/` is a local audit trail, ignored by git: the manifest,
the sample ids, the gate cells, the audit rows, and `report.md`. The harvest,
sample, and audit steps replace each session file name with a stable
`session-<hash>` alias before they write there, the manifest keeps only list-name
counts, and the session root becomes `<SESSION-ROOT>`. `evals/data/v3/cases.jsonl`,
`facts.jsonl`, and `answers.*` stay local because they hold session text.

`evals/.gitignore` ignores all of `evals/data/` except `evals/data/synthetic/`.
`evals/privacy.test.ts` fails when git tracks any other file under `evals/data/`,
or a legacy `data-<version>/` or `<version>-evidence/` path.

## Project structure

| File                                | Purpose                                                          |
| ----------------------------------- | ---------------------------------------------------------------- |
| `src/core/domain.ts`                | Schema domain model (`TodoItem`, `TodoList`, `TrackerState`)     |
| `src/core/deps.ts`                  | Dependency references, cycle detection, readiness, derived order |
| `src/core/store.ts`                 | `TrackerStore` service with `Effect.Ref` state                   |
| `src/core/persistence.ts`           | `TrackerPersistence` service (save and restore snapshots)        |
| `src/compaction/observations.ts`    | Resolves declared references and products against disk           |
| `src/compaction/rules.ts`           | The rule table, `ACCEPTED_RULES`, and the gate constants         |
| `src/compaction/footprint.ts`       | Records what each batch wrote, read, and ran                     |
| `src/compaction/settle.ts`          | The boundary decision: rules first, then the classifier          |
| `src/compaction/digest.ts`          | The bounded classifier input                                     |
| `src/compaction/decision-record.ts` | The `tracker/reliance-decision` session entry                    |
| `src/compaction/classifier.ts`      | The classifier gateway                                           |
| `src/compaction/pointer.ts`         | The resume pointer and its custom entry                          |
| `src/compaction/settings.ts`        | The `tui.json` reader                                            |
| `src/presentation/ui.ts`            | Widget pane and interactive `/tracker` component                 |
| `src/presentation/tool-metadata.ts` | Tool parameters, result details, and display labels              |
| `src/index.ts`                      | Pi bridge: tool, command, session hooks, widget refresh          |
| `src/**/*.test.ts`                  | Test suites, colocated with each module                          |
