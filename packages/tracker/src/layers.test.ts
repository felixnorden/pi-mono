import { assert, it } from "@effect/vitest";
import { Array as EffectArray, Effect, Record as EffectRecord } from "effect";
import { containsSymbol, type FileProbe } from "./compaction/observations.ts";
import { emptyState, encodeState } from "./core/domain.ts";
import { TrackerPersistence } from "./core/persistence.ts";
import { TrackerStore } from "./core/store.ts";
import { CUSTOM_TYPE, makeTrackerRuntime, type TrackerRuntimeDeps } from "./layers.ts";

// ---------------------------------------------------------------------------
// makeTrackerRuntime — the tracker package's one composition point. Moving the
// graph out of the bridge must not change what it serves (Slice 7).
// ---------------------------------------------------------------------------

/** A probe over a path-to-text map, the same double the settle tests use. */
const probeOf = (files: Readonly<Record<string, string>>): FileProbe => ({
  read: (path) => files[path],
  findSymbol: (symbol) =>
    EffectArray.map(
      EffectArray.filter(EffectRecord.toEntries(files), ([, text]) => containsSymbol(text, symbol)),
      ([path]) => path,
    ),
});

const depsOver = (
  appendEntry: (type: string, data: unknown) => void,
  probe: FileProbe = probeOf({}),
): TrackerRuntimeDeps => ({
  appendEntry,
  configPath: "/tmp/x/compaction.json",
  probe,
});

it.effect("the composed runtime serves the store and the decision services", () => {
  // Arrange
  const runtime = makeTrackerRuntime(depsOver(() => {}));

  // Act
  const program = Effect.flatMap(TrackerStore, (store) => store.createList("Work"));

  // Assert
  return Effect.promise(() => runtime.runPromise(program)).pipe(
    Effect.tap((list) => Effect.sync(() => assert.strictEqual(list.id, 1))),
    Effect.asVoid,
  );
});

it.effect("the persistence layer keeps its injected append boundary", () => {
  // Arrange: a recording append, one state to round-trip.
  const appends: Array<{ type: string; data: unknown }> = [];
  const runtime = makeTrackerRuntime(
    depsOver((type, data) => {
      appends.push({ type, data });
    }),
  );
  const state = emptyState();

  // Act
  const program = Effect.gen(function* () {
    const persistence = yield* TrackerPersistence;
    yield* persistence.save(state);
    return yield* persistence.restore(encodeState(state));
  });

  // Assert: exactly one append, and the restored state matches.
  return Effect.promise(() => runtime.runPromise(program)).pipe(
    Effect.tap((restored) =>
      Effect.sync(() => {
        assert.strictEqual(appends.length, 1);
        assert.strictEqual(appends[0]?.type, CUSTOM_TYPE);
        assert.deepStrictEqual(restored, state);
      }),
    ),
    Effect.asVoid,
  );
});

it("the factory builds nothing until first use", () => {
  // Arrange: recording boundary doubles, but no runPromise.
  const calls: string[] = [];
  const appends: string[] = [];
  const probe: FileProbe = {
    read: (path) => {
      calls.push(path);
      return undefined;
    },
    findSymbol: (symbol) => {
      calls.push(symbol);
      return [];
    },
  };

  // Act
  makeTrackerRuntime(
    depsOver((type) => {
      appends.push(type);
    }, probe),
  );

  // Assert: the runtime is lazy, so construction touched nothing.
  assert.deepStrictEqual(calls, []);
  assert.deepStrictEqual(appends, []);
});
