---
"@ftrdotdev/pi-test-kit": minor
---

Add `withVitest`, which boots a Vitest instance for one test and closes it when
the body settles. The boot and the close are promise-returning host calls, so they
cross into `Effect` once, in the package that already holds the shared test
helpers; six test bodies no longer carry the same `try`/`finally` scaffold.
