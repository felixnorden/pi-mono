# Repository instructions

This repository is a Bun workspace of Pi packages. `packages/delegates`,
`packages/tracker`, `packages/tui` and `packages/inquiry` use the Effect
TypeScript library.

# Effect conventions

Read the shared guide
[`node_modules/@ftrdotdev/effect-conventions/docs/effect-conventions.md`](node_modules/@ftrdotdev/effect-conventions/docs/effect-conventions.md)
and the repository additions in
[`docs/effect-conventions.md`](docs/effect-conventions.md) before you write
Effect code. They hold the build order, the layer, naming and modelling
decisions, and the lint rule or check that proves each one.

Do not invent a pattern. The document names one exemplar service per case. Copy
the exemplar's shape and names.

# Before you commit

Run the full gate from the repository root:

```sh
bun run check:full
```

It runs format check, doctor, the package and root typechecks, the package and
root lints, tests, evals, the Node real-child suite and the policy check. Fix
every failure before you commit.

Fix every lint warning. Each `lint` and `lint:fix` script passes
`--deny-warnings`, so one warning fails the run. Run `bun run lint:fix` for the
fixes oxlint can apply, then fix the rest by hand. Add a suppression comment,
and state the reason, only when the rule is wrong for that line.

`bun run check:full` must exit 0. A warning is a failure, not a note.

# Learning more about Effect

This repository uses the Effect Typescript library.

Before writing any Effect code, first read the editing package's
`node_modules/effect/AGENTS.md` (for example
`packages/delegates/node_modules/effect/AGENTS.md`) **completely**, and follow the
links in the file when required.

If you need to learn more about particular Effect apis and concepts that the
guide doesn't cover, search through the source code in that package's
`node_modules/effect/src`.
