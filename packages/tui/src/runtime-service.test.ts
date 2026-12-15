// Each test is its own entry point: it builds a fresh layer for one scenario and
// runs its effects inside it, so providing there is the pattern the rule allows.
/* oxlint-disable effecttsgo/strict-effect-provide */
import { assert, it } from "@effect/vitest";
import { Deferred, Duration, Effect, Fiber, Option } from "effect";
import { createTuiSessionHost } from "./layers.ts";
import type { RuntimeEnv } from "./runtime.ts";
import { RuntimeInfoService, RuntimeInfoServiceTestLayer } from "./runtime-service.ts";
import type { FooterState } from "./state.ts";

// ---------------------------------------------------------------------------
// RuntimeInfoService — synchronous last-known read over an asynchronous,
// cached, generation-guarded probe. The env is a stub container of effectful
// closures (London school at the boundary this module owns).
// ---------------------------------------------------------------------------

const serviceOver = (env: RuntimeEnv, getState: () => FooterState, getGeneration: () => number) =>
  Effect.service(RuntimeInfoService).pipe(
    Effect.provide(RuntimeInfoServiceTestLayer(env, getState, getGeneration)),
  );

it.live("current() is empty before the first refresh and never awaits", () =>
  Effect.gen(function* () {
    // Arrange: a probe that never answers.
    const host = createTuiSessionHost();
    const env: RuntimeEnv = {
      matches: (_cwd, def) => Effect.succeed(def.name === "nodejs"),
      fingerprint: () => Effect.succeed("fp"),
      version: () => Effect.never,
    };
    const svc = yield* serviceOver(
      env,
      () => host.state,
      () => 1,
    );

    // Act: the synchronous read, then a refresh that will be cut short.
    const before = svc.current();
    const timedOut = yield* Effect.timeoutOption(svc.refresh("/p"), Duration.millis(50));

    // Assert: a synchronous read that awaited would hang the test itself.
    assert.deepStrictEqual(before, []);
    assert.ok(Option.isNone(timedOut));
    assert.deepStrictEqual(svc.current(), []);
  }),
);

it.effect("refresh publishes the probe result through the synchronous read", () =>
  Effect.gen(function* () {
    // Arrange
    const host = createTuiSessionHost();
    const env: RuntimeEnv = {
      matches: (_cwd, def) => Effect.succeed(def.name === "nodejs"),
      fingerprint: () => Effect.succeed("fp"),
      version: () => Effect.succeed("20.11.0"),
    };
    const svc = yield* serviceOver(
      env,
      () => host.state,
      () => 1,
    );

    // Act
    yield* svc.refresh("/p");

    // Assert: read synchronously, in the expression position a render uses.
    assert.deepStrictEqual(svc.current(), [{ name: "nodejs", version: "20.11.0" }]);
  }),
);

it.effect("a stale probe result is dropped (async probe ordering)", () =>
  Effect.gen(function* () {
    // Arrange: the first probe parks until the gate opens.
    const host = createTuiSessionHost();
    const gate = yield* Deferred.make<void>();
    let target = "nodejs";
    let generation = 1;
    const env: RuntimeEnv = {
      matches: (_cwd, def) => Effect.succeed(def.name === target),
      fingerprint: () => Effect.succeed("fp"),
      version: (def) =>
        def.name === "nodejs"
          ? Deferred.await(gate).pipe(Effect.as("20.11.0"))
          : Effect.succeed("1.80.0"),
    };
    const svc = yield* serviceOver(
      env,
      () => host.state,
      () => generation,
    );

    // Act: fork the first refresh, change the generation, run the second.
    const first = yield* Effect.forkChild(svc.refresh("/p"));
    generation = 2;
    target = "rust";
    yield* svc.refresh("/p");
    yield* Deferred.succeed(gate, undefined);
    yield* Fiber.join(first);

    // Assert: only the current generation's probe is published.
    assert.deepStrictEqual(svc.current(), [{ name: "rust", version: "1.80.0" }]);
  }),
);

it.effect("the cache is keyed by cwd + fingerprint and bounded at 32", () =>
  Effect.gen(function* () {
    // Arrange: a counting env behind the service's own cache (D9).
    const host = createTuiSessionHost();
    let versionProbes = 0;
    const env: RuntimeEnv = {
      matches: (_cwd, def) => Effect.succeed(def.name === "nodejs"),
      fingerprint: () => Effect.succeed("fp"),
      version: () => {
        versionProbes += 1;
        return Effect.succeed("20.11.0");
      },
    };
    const svc = yield* serviceOver(
      env,
      () => host.state,
      () => 1,
    );

    // Act: three reads of one cwd with an unchanged fingerprint.
    yield* svc.refresh("/a");
    yield* svc.refresh("/a");
    yield* svc.refresh("/a");

    // Assert: one probe serves all three.
    assert.strictEqual(versionProbes, 1);

    // Act: 40 distinct cwds, then the first one again.
    for (let i = 0; i < 40; i++) yield* svc.refresh(`/cwd-${i}`);
    yield* svc.refresh("/a");

    // Assert: the bound is observable through call counts: /a was evicted.
    assert.strictEqual(versionProbes, 42);
  }),
);

it.effect("a changed fingerprint re-probes the version", () =>
  Effect.gen(function* () {
    // Arrange: a fingerprint the test moves, the way a touched marker does.
    const host = createTuiSessionHost();
    let versionProbes = 0;
    let fingerprint = "fp-1";
    const env: RuntimeEnv = {
      matches: (_cwd, def) => Effect.succeed(def.name === "nodejs"),
      fingerprint: () => Effect.succeed(fingerprint),
      version: () => {
        versionProbes += 1;
        return Effect.succeed("20.11.0");
      },
    };
    const svc = yield* serviceOver(
      env,
      () => host.state,
      () => 1,
    );

    // Act: two reads with an unchanged fingerprint, then one after a change.
    yield* svc.refresh("/a");
    yield* svc.refresh("/a");
    const unchanged = versionProbes;
    fingerprint = "fp-2";
    yield* svc.refresh("/a");

    // Assert: the cache hit served the second read; the change re-probed.
    assert.strictEqual(unchanged, 1);
    assert.strictEqual(versionProbes, 2);
  }),
);

it.effect("the service publishes into the host snapshot both providers read", () =>
  Effect.gen(function* () {
    // Arrange
    const host = createTuiSessionHost();
    const env: RuntimeEnv = {
      matches: (_cwd, def) => Effect.succeed(def.name === "nodejs"),
      fingerprint: () => Effect.succeed("fp"),
      version: () => Effect.succeed("20.11.0"),
    };
    const svc = yield* serviceOver(
      env,
      () => host.state,
      () => 1,
    );

    // Act
    yield* svc.refresh("/p");

    // Assert
    assert.deepStrictEqual(host.state.runtime, svc.current());
    assert.deepStrictEqual(host.state.runtime, [{ name: "nodejs", version: "20.11.0" }]);
  }),
);

it.effect("a version probe that answers nothing yields a runtime without a version", () =>
  Effect.gen(function* () {
    // Arrange
    const host = createTuiSessionHost();
    const env: RuntimeEnv = {
      matches: (_cwd, def) => Effect.succeed(def.name === "nodejs"),
      fingerprint: () => Effect.succeed("fp"),
      version: () => Effect.undefined,
    };
    const svc = yield* serviceOver(
      env,
      () => host.state,
      () => 1,
    );

    // Act/Assert: no version key, and no failure. (The failing *command* case
    // lives in runtime.test.ts, where the production env reads the exit code.)
    yield* svc.refresh("/p");
    assert.deepStrictEqual(svc.current(), [{ name: "nodejs" }]);
  }),
);
