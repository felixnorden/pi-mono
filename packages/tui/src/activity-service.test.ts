// Each test is its own entry point: it builds a fresh layer for one scenario and
// runs its effects inside it, so providing there is the pattern the rule allows.
/* oxlint-disable effecttsgo/strict-effect-provide */
import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import { ActivityService, ActivityServiceTestLayer } from "./activity.ts";
import { createTuiSessionHost, type TuiSessionHost } from "./layers.ts";

const ZERO = { inference: 0, tool: 0, wait: 0, total: 0 };

/** Resolves the service over a given host, the way `main` receives it. */
const svcOver = (host: TuiSessionHost) =>
  Effect.service(ActivityService).pipe(Effect.provide(ActivityServiceTestLayer(() => host.state)));

// ---------------------------------------------------------------------------
// ActivityService — owns dispatch and the per-session reset of the tracker
// that lives in FooterState.tracker. The state machine itself stays pure
// (activity.test.ts); the service is the only writer of the slot.
// ---------------------------------------------------------------------------

it.effect("dispatching a run start opens the current tracker", () =>
  Effect.gen(function* () {
    // Arrange
    const host = createTuiSessionHost();
    const svc = yield* svcOver(host);

    // Act
    svc.handle({ type: "run_start", now: 1000 });

    // Assert
    assert.deepStrictEqual(svc.tracker().breakdown(4000), { ...ZERO, total: 3000 });
  }),
);

it.effect("reset installs a fresh tracker and leaves the previous run unreadable", () =>
  Effect.gen(function* () {
    // Arrange
    const host = createTuiSessionHost();
    const svc = yield* svcOver(host);
    svc.handle({ type: "run_start", now: 1000 });

    // Act
    svc.reset();

    // Assert
    assert.strictEqual(svc.tracker().isRunOpen(), false);
    assert.deepStrictEqual(svc.tracker().breakdown(4000), ZERO);
  }),
);

it.effect("the state slot and the service return the same instance", () =>
  Effect.gen(function* () {
    // Arrange
    const host = createTuiSessionHost();
    const svc = yield* svcOver(host);
    const before = host.state.tracker;

    // Act
    svc.reset();

    // Assert
    assert.notStrictEqual(before, host.state.tracker);
    assert.strictEqual(host.state.tracker, svc.tracker());
  }),
);

it.effect("the tracker is read live, never captured at build", () =>
  Effect.gen(function* () {
    // Arrange
    const host = createTuiSessionHost();
    const svc = yield* svcOver(host);
    const read = () => svc.tracker();

    // Act
    svc.reset();
    read().handle({ type: "run_start", now: 0 });

    // Assert
    assert.strictEqual(read().isRunOpen(), true);
  }),
);

it.effect("two hosts do not share a tracker (regression guard, not a red test)", () =>
  Effect.gen(function* () {
    // Arrange
    const firstHost = createTuiSessionHost();
    const secondHost = createTuiSessionHost();
    const first = yield* svcOver(firstHost);
    const second = yield* svcOver(secondHost);

    // Act
    first.handle({ type: "run_start", now: 1000 });

    // Assert
    assert.strictEqual(second.tracker().isRunOpen(), false);
  }),
);
