---
"@ftrdotdev/pi-tui": patch
"@ftrdotdev/pi-tracker": patch
"@ftrdotdev/pi-inquiry": patch
"@ftrdotdev/pi-qrspi": patch
---

Move the Pi packages to `1.5.0` and build tool parameter schemas with
`@earendil-works/pi-schema`.

- `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, and
  `@earendil-works/pi-tui` move from `1.4.0` to `1.5.0`. Pi 1.5.0 validates
  tool arguments with `@earendil-works/pi-schema`.
- `pi-tracker` and `pi-tui` build `parameters` with pi-schema builders and
  derive the parameter types from pi-schema's `Static`. The `typebox` peer
  dependency is removed.
- `pi-inquiry` drops its TypeBox type import. Its Effect-generated JSON Schema
  passes to Pi unchanged.
- Tool validation errors now use pi-schema messages, such as
  `recommended: expected boolean, got string`.
