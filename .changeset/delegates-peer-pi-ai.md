---
"@ftrdotdev/pi-delegates": patch
---

Declare `@earendil-works/pi-ai` as a peer dependency with a `*` range, so the
extension loader hands the extension the host's copy instead of installing a
second one. The loader warns about the old dependency entry on every launch.
