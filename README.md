# pi-mono

A monorepo of [pi](https://pi.dev) packages built with
[Effect](https://effect.website). Each published package is a pi extension under
the `@ftrdotdev` scope.

<img src="docs/images/demo.gif" width="880" alt="A pi session with all three packages loaded: the tracker widget lists three release steps above the editor, the model's question tool asks which changeset bump to use, and the answer closes the prompt">

A session with `pi-tui`, `pi-tracker` and `pi-inquiry` loaded: the tracker
widget above the editor, and the model's `question` tool waiting for an answer.

## Packages

| Package                                      | npm                                                                                | What it does                                                                                                                                                        |
| -------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [pi-tui](packages/tui/README.md)             | [`@ftrdotdev/pi-tui`](https://www.npmjs.com/package/@ftrdotdev/pi-tui)             | House TUI components (themed `BorderedBox`, the pure `box-frame` model) and the pi interface extension: header, footer, editor, `/settings`, preview, telemetry     |
| [pi-tracker](packages/tracker/README.md)     | [`@ftrdotdev/pi-tracker`](https://www.npmjs.com/package/@ftrdotdev/pi-tracker)     | Session-persistent todolists: `tracker` tool, `/tracker` command, live widget above the editor                                                                      |
| [pi-inquiry](packages/inquiry/README.md)     | [`@ftrdotdev/pi-inquiry`](https://www.npmjs.com/package/@ftrdotdev/pi-inquiry)     | Interactive `question` tool: option lists, tabbed forms, free-text answers                                                                                          |
| [pi-delegates](packages/delegates/README.md) | [`@ftrdotdev/pi-delegates`](https://www.npmjs.com/package/@ftrdotdev/pi-delegates) | Durable agent delegation: `delegate_launch`, `delegate_control`, `delegate_status`, inspector strip and `ctrl+space` overlay, runs and gates that survive a restart |
| [pi-qrspi](packages/qrspi/README.md)         | [`@ftrdotdev/pi-qrspi`](https://www.npmjs.com/package/@ftrdotdev/pi-qrspi)         | Six-phase planning workflow: questions, research, design, structure, plan, iterate, with one committed artifact per phase and an approval gate between phases       |

## How the packages fit

<img src="docs/images/architecture.svg" width="880" alt="Diagram: pi-tui, pi-tracker, pi-inquiry and pi-delegates each register into the pi coding agent, while tracker, inquiry and delegates import the shared box frame from pi-tui">

Each package is independent and publishes on its own. Every one registers its
tools, commands, widgets and chrome through the `pi` field in its
`package.json`. `pi-tracker`, `pi-inquiry` and `pi-delegates` render through the
box frame that `pi-tui` exports, so every surface shares one theme and one
border.

## Install

Each package is a pi extension. Install it with pi:

```bash
pi install npm:@ftrdotdev/pi-tui
pi install npm:@ftrdotdev/pi-tracker
pi install npm:@ftrdotdev/pi-inquiry
pi install npm:@ftrdotdev/pi-delegates
```

To try one without installing it:

```bash
pi -e npm:@ftrdotdev/pi-inquiry
```

See each package README for usage.

## Development

```bash
bun install           # install workspaces
bun run check         # format check + doctor + typecheck + lint + the unit and eval runs
bun run check:full    # commit gate: check plus the Node real-child suite and the policy check
bun run test          # one runner invocation over the six unit projects
bun run test:evals    # run the tracker's eval corpus; part of `check`
bun run coverage      # one coverage report over the package source trees; no threshold
bun run test:shuffle  # the same run under three recorded seeds; not part of `check`
bun lint              # lint the package you're in (from the repo root: all)
bun run doctor        # check the pinned lint toolchain and patch
bun run typecheck     # type check the package you're in (from the root: all)
```

`bun run test` is one Vitest invocation over one root `vitest.config.ts`. Its
`projects` list names the six unit configurations by path, so the report names
every project and `Test Files` counts only unit files. A package's own
`bun run test` runs the same harness for that package.

The tracker's eval corpus runs only under `bun run test:evals`. Its project is
`tracker-evals`, and the default `bun run test` and `bun run check` exclude it by
construction: no unit project states `evals/` in its roots. The corpus reads
files under `packages/tracker/evals/data/`, which `.gitignore` excludes, so a
fresh clone must regenerate them (`bun run eval:label`) before the eval suite
passes; a clone that never runs the evals is unaffected.

`bun run coverage` answers one question: which source lines do the unit projects
execute? It is on demand, has no threshold and is not part of `test` or `check`.
Do not read it as a quality gate or a target: a low number names an area nobody
chose to test, not a failure, and adding a threshold is a separate decision with
its own design.

The compiler options and the `@effect/language-service` plugin live in the root
`tsconfig.json`. The plugin runs with `diagnostics: false`: it keeps its
refactors and `Effect.fn` rewrites only. The root `oxlint.config.ts` extends the
`recommended` preset from `@ftrdotdev/effect-conventions`, which composes the
Effect `style`, `correctness`, `antipattern`, `effectNative` and `recommended`
presets with the package's ten structural rules, and it is the sole owner of
the Effect diagnostics. Packages inherit both and override only what they must —
`pi-qrspi` sets Node ESM resolution. The lint gate runs
`effect-tsgo --tsrs-lint oxlint --type-aware` so the type-aware rules run on the
patched `tsrs` backend; `bun run doctor` checks the pinned toolchain.

The packages share a dev toolchain via the `catalogs` in the root
`package.json`: `effect`, `pi`, and `tooling`.

## Publishing

Packages are published with `bun publish` — npm cannot resolve the
`catalog:` and `workspace:` dependency refs this repo uses. The root scripts
publish in dependency order (pi-tui first):

```bash
bun run publish:packages        # tui -> tracker -> inquiry -> qrspi -> delegates
bun run publish:delegates       # or publish one  (tui, tracker, inquiry, qrspi, delegates)
```

`--ignore-scripts` is used because `bun publish` runs lifecycle scripts
without the workspace `.bin` on PATH; the `prepare` scripts only patch local
dev tooling and do not affect the tarball.

Packages declare `publishConfig.access: "public"` (scoped packages default
to restricted on npm) and carry the `pi-package` keyword for the
[pi package gallery](https://pi.dev/packages).

## Releases

Version bumps and changelogs are managed with
[changesets](https://changesets.dev). Each change ships with a changeset file
that records its bump type (`patch` / `minor` / `major`) and notes:

```bash
bun changeset   # create a changeset for the current change
```

Apply the pending changesets (bumps versions, updates internal
`@ftrdotdev/*` dependency ranges, and writes each package's `CHANGELOG.md`),
refresh the lockfile, then commit the bump before you publish:

```bash
bun run version:packages
bun install
git add -A
git commit -m "chore(release): pi-tui X.Y.Z, pi-tracker X.Y.Z, pi-inquiry X.Y.Z, pi-qrspi X.Y.Z, pi-delegates X.Y.Z"
```

Publish the bumped packages in dependency order, then tag the bump commit and
push:

```bash
bun run publish:packages    # tui -> tracker -> inquiry -> qrspi -> delegates
bunx changeset git-tag
git push -u origin HEAD
git push --tags
```

Tag after the commit: `changeset git-tag` tags `HEAD`, so an uncommitted
version bump would put the tags on the previous commit. The one-shot
`bun run release` script skips the commit and the `bun install` step; run the
steps above for a real release.

Each published package gets its own `CHANGELOG.md`. Keep `"CHANGELOG.md"` in
the package `files` array. Pi reads the package changelog after an update and
lists the new entries under "Extension Updates" on the next fresh launch, so a
tarball without the file never shows release notes.

> `@ftrdotdev/pi-qrspi` ships skills fetched at `prepack` time
> (`bun run fetch:skills`), so `publish:qrspi` runs the fetch before
> `bun publish`. It versions independently of the fixed group; add a changeset
> when the bundled skills change.

## License

[MIT](LICENSE) © 2025 Felix Nordén
