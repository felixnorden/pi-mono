# Repository instructions

This repository is a Bun workspace of Pi packages. `packages/delegates`,
`packages/tracker`, `packages/tui` and `packages/inquiry` use the Effect
TypeScript library.

# Effect conventions

Read [`docs/effect-conventions.md`](docs/effect-conventions.md) before you write
Effect code. It holds the layer, naming and composition decisions that no linter
or type checker enforces.

Do not invent a pattern. The document names one exemplar service per case. Copy
the exemplar's shape and names.

# Learning more about Effect

This repository uses the Effect Typescript library.

Before writing any Effect code, first read `node_modules/effect/AGENTS.md`
**completely**, and follow the links in the file when required.

If you need to learn more about particular Effect apis and concepts that the
guide doesn't cover, search through the source code in `node_modules/effect/src`.
