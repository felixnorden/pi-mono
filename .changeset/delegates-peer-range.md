---
"@ftrdotdev/pi-delegates": patch
---

Declare every host-provided peer with a `"*"` range, including
`@earendil-works/pi-coding-agent`, as the other packages and Pi's package guide
do. The exact `1.6.0` pin rejected a newer host for no runtime benefit: the load
check already compares the host's `@earendil-works/pi-ai` against the version
`pi-durable` pins, and Pi suppresses peer installation for managed packages. A
plain `npm install` still resolves the peer, but no longer to one fixed version.
