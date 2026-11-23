# pi-mono

A monorepo of [pi](https://pi.dev) packages built with
[Effect](https://effect.website). Each workspace package is a pi extension
shipped on npm under the `@ftrdotdev` scope.

## Packages

| Package                                  | npm                                                                            | What it does                                                                                                                                                    |
| ---------------------------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [pi-tui](packages/tui/README.md)         | [`@ftrdotdev/pi-tui`](https://www.npmjs.com/package/@ftrdotdev/pi-tui)         | House TUI components (themed `BorderedBox`, the pure `box-frame` model) and the pi interface extension: header, footer, editor, `/settings`, preview, telemetry |
| [pi-tracker](packages/tracker/README.md) | [`@ftrdotdev/pi-tracker`](https://www.npmjs.com/package/@ftrdotdev/pi-tracker) | Session-persistent todolists: `tracker` tool, `/tracker` command, live widget above the editor                                                                  |
| [pi-inquiry](packages/inquiry/README.md) | [`@ftrdotdev/pi-inquiry`](https://www.npmjs.com/package/@ftrdotdev/pi-inquiry) | Interactive `question` tool: option lists, tabbed forms, free-text answers                                                                                      |

## Install

Each package is a pi extension. Install it with pi:

```bash
pi install npm:@ftrdotdev/pi-tui
pi install npm:@ftrdotdev/pi-tracker
pi install npm:@ftrdotdev/pi-inquiry
```

To try one without installing it:

```bash
pi -e npm:@ftrdotdev/pi-inquiry
```

See each package README for usage.

## Development

```bash
bun install           # install workspaces
bun run check         # format check + typecheck + lint + test every package
bun run test          # run every package's tests (`bun test` runs bun's runner)
bun lint              # lint the package you're in (from the repo root: all)
bun run typecheck     # type check the package you're in (from the root: all)
```

The compiler options and the `@effect/language-service` plugin live in the root
`tsconfig.json`; the root `oxlint.config.ts` extends the Effect recommended
preset. Packages inherit both and override only what they must — `pi-qrspi`
sets Node ESM resolution.

The packages share a dev toolchain via the `catalogs` in the root
`package.json`: `effect`, `pi`, and `tooling`.

## Publishing

Packages are published with `bun publish` — npm cannot resolve the
`catalog:` and `workspace:` dependency refs this repo uses. The root scripts
publish in dependency order (pi-tui first):

```bash
bun run publish:packages        # tui -> tracker -> inquiry -> qrspi
bun run publish:tui             # or publish one  (tracker, inquiry, qrspi)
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
git commit -m "chore(release): pi-tui X.Y.Z, pi-tracker X.Y.Z, pi-inquiry X.Y.Z, pi-qrspi X.Y.Z"
```

Publish the bumped packages in dependency order, then tag the bump commit and
push:

```bash
bun run publish:packages    # tui -> tracker -> inquiry -> qrspi
bunx changeset git-tag
git push -u origin HEAD
git push --tags
```

Tag after the commit: `changeset git-tag` tags `HEAD`, so an uncommitted
version bump would put the tags on the previous commit. The one-shot
`bun run release` script skips the commit and the `bun install` step; run the
steps above for a real release.

Each published package gets its own `CHANGELOG.md`.

> `@ftrdotdev/pi-qrspi` ships skills fetched at `prepack` time
> (`bun run fetch:skills`), so `publish:qrspi` runs the fetch before
> `bun publish`. It versions independently of the fixed group; add a changeset
> when the bundled skills change.

## License

[MIT](LICENSE) © 2025 Felix Nordén
