import { Effect, Layer, ManagedRuntime } from "effect";
import { ControlPlane } from "../src/control/plane.ts";
import { Broker } from "../src/runtime/broker.ts";
import { ClockService } from "../src/runtime/clock.ts";
import { LogSinkService, nullLogSink } from "../src/runtime/log.ts";
import { RunRouter } from "../src/runtime/router.ts";
import { GroupCoordinator } from "../src/domain/orchestration/group.ts";
import type { SupervisorGraph, SupervisorHandle } from "../src/runtime/supervisor.ts";
import { DEFAULTS } from "../src/runtime/config.ts";

/**
 * A supervisor handle over a real plane and a router double: the surface test
 * supplies the claim, read and action answers, and the plane holds the rows the
 * wait reads. Nothing touches a run store. Seed or read rows with
 * `handle.run(Effect.flatMap(ControlPlane, ...))`.
 */
export const supervisorHandleFor = (options: {
  readonly router: RunRouter["Service"];
  /** The coordinator a group launch reads; a caller that launches no group leaves it out. */
  readonly groups?: GroupCoordinator["Service"];
  readonly now?: () => number;
}): SupervisorHandle => {
  const sinks = LogSinkService.layer(nullLogSink);
  const managed = ManagedRuntime.make(
    Layer.mergeAll(
      RunRouter.layerTest(options.router),
      GroupCoordinator.layerTest(
        options.groups ?? {
          open: () => Effect.die("this handle opens no group"),
          react: () => Effect.succeedNone,
          resume: () => Effect.succeedNone,
        },
      ),
      ControlPlane.layerTest(),
      Broker.layer().pipe(Layer.provideMerge(sinks)),
      ClockService.layer(options.now ?? Date.now),
      sinks,
    ),
  );
  return {
    runtime: {
      sessionId: "session-test",
      sessionDir: "/tmp/pi-delegates-supervisor-test",
      socketPath: "/tmp/pi-delegates-supervisor-test.sock",
      controlPlanePath: ":memory:",
      runStoreDir: "/tmp/pi-delegates-supervisor-test/runs",
      log: nullLogSink,
      config: { ...DEFAULTS, diagnostics: [] },
    },
    run: <A, E>(effect: Effect.Effect<A, E, SupervisorGraph>): Effect.Effect<A, E> =>
      // oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- the managed runtime provides exactly the supervisor graph, which Effect cannot narrow through a context value
      Effect.flatMap(Effect.orDie(managed.contextEffect), (context) =>
        Effect.provide(effect, context),
      ) as Effect.Effect<A, E>,
    close: () => managed.dispose(),
  };
};
