---
"@ftrdotdev/pi-tui": patch
"@ftrdotdev/pi-tracker": patch
"@ftrdotdev/pi-inquiry": patch
---

Turn on the `effectNative` preset and convert the tree, so `bun run lint` reports
nothing under it. No public API change.

The code now reaches for the Effect helper the rule asks for: `effect/Array`,
`effect/String` and `effect/Record` instead of the platform's methods, `Schema`
for a decode and an encode, `DateTime` and `Clock` for a timestamp, and `Console`
for a line. A synchronous `Schema` decode that could not leave an Effect body uses
the `*Result` form with `Result.getOrThrow`. `String.repeat` with a negative count
returns an empty string where it used to throw, and `Array.join` takes an explicit
separator.

Dependency bump: oxlint 1.95, `@effect/tsgo` 0.74.2, effect 4.2.0, vitest 5.1.2.
