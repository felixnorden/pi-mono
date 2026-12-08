---
"@ftrdotdev/pi-delegates": patch
"@ftrdotdev/pi-qrspi": patch
---

Turn on the `effectNative` preset and convert the tree, so `bun run lint` reports
nothing under it. No public API change.

The code now reaches for the Effect helper the rule asks for: `effect/Array`,
`effect/String` and `effect/Record` instead of the platform's methods, `Schema`
for a decode and an encode, `DateTime` and `Clock` for a timestamp, and `Console`
for a line. The sites that cannot convert keep their platform call behind a
one-line disable that names the interface they wrap — the pi host's callbacks and,
here, the Promise-only `@earendil-works/pi-durable` ports.

Dependency bump: oxlint 1.95, `@effect/tsgo` 0.74.2, effect 4.2.0, vitest 5.1.2.
