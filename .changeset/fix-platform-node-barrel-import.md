---
"@ftrdotdev/pi-delegates": patch
---

Import the `@effect/platform-node` modules by subpath (`NodeSocket`,
`NodeSocketServer`, `NodeChildProcessSpawner`) instead of the package barrel.
The barrel re-exports `NodeRedis`, which imports the optional `redis` peer
dependency at module load, so the extension failed to load when `redis` was
not installed.
