import { Effect } from "effect";
import { createVitest, type CliOptions, type Vitest } from "vitest/node";

/**
 * A real Vitest instance, booted for one test and closed when its body settles.
 *
 * `createVitest` and `close` are promise-returning host calls, so they cross the
 * boundary through `Effect.promise`: the instance runs on real timers, not the
 * test clock. Booting it once and releasing it in `acquireUseRelease` keeps the
 * close on the failure path, where a `try`/`finally` would otherwise need the
 * whole body indented inside it.
 *
 * `watch` defaults to `false`: a test that leaves a watcher running never exits.
 */
export const withVitest = <A, E, R>(
  options: CliOptions,
  body: (vitest: Vitest) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.promise(() => createVitest({ watch: false, ...options })),
    body,
    (vitest) => Effect.promise(() => vitest.close()),
  );
