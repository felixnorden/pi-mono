// Each test is its own entry point: it builds a fresh layer for one scenario and
// runs its effects inside it, so providing there is the pattern the rule allows.
/* oxlint-disable effecttsgo/strict-effect-provide */
import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import { ActivityService } from "./activity.ts";
import { createTuiSessionHost, tuiServicesLayer } from "./layers.ts";
import { RuntimeInfoService } from "./runtime-service.ts";
import { SessionLifecycleService } from "./session-lifecycle.ts";
import { TurnTelemetryService } from "./telemetry.ts";
import { UsageTotalsService } from "./usage-totals-service.ts";
import { PreviewService } from "./ui/preview.ts";

/** The env key one env-based runtime (conda) matches on. */
const CONDA_ENV = "CONDA_DEFAULT_ENV";

/** The two injected primitives, stubbed so no test reads the host environment. */
const platform = {
  homeDir: "/tmp/pi-tui-test-home",
  getEnv: (name: string) => (name === CONDA_ENV ? "pi-tui-test" : undefined),
} as const;

// ---------------------------------------------------------------------------
// tuiServicesLayer — the one per-program composition point. Building it must
// resolve every stateful service from one graph, and the usage cache must see
// the same session generation the handlers advance (D4/D11, end state 2).
// ---------------------------------------------------------------------------

it.effect("every stateful service resolves from one build", () =>
  Effect.gen(function* () {
    // Arrange: the host `main` receives.
    const host = createTuiSessionHost();

    // Act: resolve all five tags from the production layer graph.
    const program = Effect.gen(function* () {
      const lifecycle = yield* SessionLifecycleService;
      const activity = yield* ActivityService;
      const telemetry = yield* TurnTelemetryService;
      const usage = yield* UsageTotalsService;
      const runtime = yield* RuntimeInfoService;

      // Assert: one instance per tag, writing the snapshot the port reads.
      const lifecycleService = yield* SessionLifecycleService;
      assert.strictEqual(lifecycleService, lifecycle);
      activity.handle({ type: "run_start", now: 0 });
      assert.strictEqual(activity.tracker(), host.state.tracker);
      assert.strictEqual(activity.tracker().isRunOpen(), true);
      activity.reset();
      assert.strictEqual(activity.tracker().isRunOpen(), false);
      assert.strictEqual(typeof telemetry.handle, "function");
      assert.strictEqual(runtime.current(), host.state.runtime);

      // The injected home directory reaches the consumer through the graph.
      const preview = yield* PreviewService;
      const resolved = yield* preview.resolveFileRef("~", platform.homeDir);
      assert.strictEqual(resolved, platform.homeDir);

      // The injected env read does too: one env-based runtime matches.
      yield* runtime.refresh(platform.homeDir);
      assert.deepStrictEqual(runtime.current(), [{ name: "conda" }]);

      // The usage cache keys on the lifecycle generation this graph built, so
      // a session start drops the fold: the two tags share one counter (D4).
      const before = usage.totals();
      lifecycle.start();
      const after = usage.totals();
      assert.notStrictEqual(after, before);
      assert.deepStrictEqual(after, before);
    });
    yield* program.pipe(Effect.provide(tuiServicesLayer(host, platform)));
  }),
);

it.effect("two builds do not share service state", () =>
  Effect.gen(function* () {
    // Arrange: two programs, the way a reload builds two graphs.
    const firstHost = createTuiSessionHost();
    const secondHost = createTuiSessionHost();

    // Act: open a run in the first build only.
    const first = yield* Effect.service(ActivityService).pipe(
      Effect.provide(tuiServicesLayer(firstHost, platform)),
    );
    first.handle({ type: "run_start", now: 0 });
    const second = yield* Effect.service(ActivityService).pipe(
      Effect.provide(tuiServicesLayer(secondHost, platform)),
    );

    // Assert
    assert.strictEqual(first.tracker().isRunOpen(), true);
    assert.strictEqual(second.tracker().isRunOpen(), false);
    assert.notStrictEqual(first.tracker(), second.tracker());
  }),
);
