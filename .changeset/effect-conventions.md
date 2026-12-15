---
"@ftrdotdev/pi-delegates": patch
"@ftrdotdev/pi-tui": patch
"@ftrdotdev/pi-tracker": patch
"@ftrdotdev/pi-inquiry": patch
---

Adopt `@ftrdotdev/effect-conventions` 0.1.2 and the `tsrs` type-aware lint
engine, replacing the repository-local Oxlint plugin. No public API change.

Services declare layers as module-level `<Service>Layer` and `<Service>TestLayer`
bindings beside the tag, keep their shape inline in `Context.Service`, and use
the shared Effect data-module aliases (`Arr`, `Str`, `Rec` and `Num`). The header
and footer render services expose `make` factories for their synchronous mount
seams, and `VimRouter` callers construct the service value where they need the
value itself. `bun run doctor` checks the shared preset, the patched toolchain
and the repository gate.

Dependency bump: `@effect/tsgo` 0.78.0, `oxlint` 1.97.0, `oxfmt` 0.82.0,
`typescript` 7.0.2, `tsrs` 7.1.0-rc.3 and the Effect packages 4.2.1.
