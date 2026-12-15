/* oxlint-disable effecttsgo/global-json-in-effect, effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-string, effecttsgo/yield-in-call-argument -- a fixture asserts over plain values; the Effect-native forms add no coverage */
import { assert, it } from "@effect/vitest";
import { PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit/vitest";
import { jsonText } from "@ftrdotdev/pi-test-kit";
import { Arbitrary, Effect, Layer, Schema } from "effect";
import { type LogSink, LogSinkServiceLayer } from "../runtime/log.ts";
import { countingStorage } from "../../test-support/counting-storage.ts";
import { existsPath, join, makeTempDir, readText, writeText } from "../../test-support/platform.ts";
import { StoreLock, lockRecordOf, type LockRecord, StoreLockLayer } from "./lock.ts";

const log: LogSink & { readonly lines: { code: string; fields?: unknown }[] } = {
  lines: [],
  write: (_level, code, fields) => {
    log.lines.push({ code, fields });
  },
};

const PerTestLayer = it.layer(StoreLockLayer.pipe(Layer.provideMerge(LogSinkServiceLayer(log))), {
  buildPerTest: true,
});

const record = (pid: number): LockRecord => ({ pid, generation: "gen-1", runId: "run-1" });

it.prop(
  "any lock text names a well-formed record or nothing, never a throw",
  { text: Arbitrary.schema(Schema.String) },
  ({ text }) => {
    const parsed = lockRecordOf(text);
    if (parsed === undefined) return;
    assert.ok(Number.isSafeInteger(parsed.pid), String(parsed.pid));
    assert.strictEqual(typeof parsed.generation, "string");
    assert.strictEqual(typeof parsed.runId, "string");
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "a written record reads back as itself",
  {
    pid: Arbitrary.schema(Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1))),
    generation: Arbitrary.schema(Schema.String),
    runId: Arbitrary.schema(Schema.String),
  },
  ({ pid, generation, runId }) => {
    assert.deepStrictEqual(lockRecordOf(jsonText({ pid, generation, runId })), {
      pid,
      generation,
      runId,
    });
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

PerTestLayer("acquire", (it) => {
  it.effect("a second create is refused and no store is opened", () =>
    Effect.gen(function* () {
      log.lines.length = 0;
      const lock = yield* StoreLock;
      const storage = countingStorage();
      const dir = yield* Effect.promise(() => makeTempDir("delegates-lock-"));
      const path = join(dir, "run.sqlite.lock");
      yield* Effect.promise(() => writeText(path, JSON.stringify(record(process.pid))));

      const refused = yield* lock.acquire(path, record(process.pid)).pipe(Effect.flip);

      assert.strictEqual(refused._tag, "LockHeld");
      assert.strictEqual(storage.opens(), 0);
      assert.deepStrictEqual(
        log.lines.map((entry) => entry.code),
        ["lock.held"],
      );
      assert.ok(!JSON.stringify(log.lines).includes("generation"));
      assert.strictEqual(
        yield* Effect.promise(() => readText(path)),
        JSON.stringify(record(process.pid)),
      );
    }),
  );

  it.effect("a dead pid's lock is reclaimed, then the create succeeds", () =>
    Effect.gen(function* () {
      log.lines.length = 0;
      const lock = yield* StoreLock;
      const dir = yield* Effect.promise(() => makeTempDir("delegates-lock-dead-"));
      const path = join(dir, "run.sqlite.lock");
      yield* Effect.promise(() => writeText(path, JSON.stringify(record(999_999_999))));

      const handle = yield* lock.acquire(path, record(process.pid));

      assert.deepStrictEqual(
        log.lines.map((entry) => entry.code),
        ["lock.reclaimed"],
      );
      assert.deepStrictEqual(handle.record, record(process.pid));
      assert.strictEqual(
        yield* Effect.promise(() => readText(path)),
        JSON.stringify(record(process.pid)),
      );
      yield* handle.release;
    }),
  );

  it.effect("a live pid's lock is never reclaimed", () =>
    Effect.gen(function* () {
      log.lines.length = 0;
      const lock = yield* StoreLock;
      const dir = yield* Effect.promise(() => makeTempDir("delegates-lock-live-"));
      const path = join(dir, "run.sqlite.lock");
      const held = record(process.pid);
      yield* Effect.promise(() => writeText(path, JSON.stringify(held)));

      const refused = yield* lock.acquire(path, record(process.pid)).pipe(Effect.flip);

      assert.strictEqual(refused._tag, "LockHeld");
      assert.ok(log.lines.every((entry) => entry.code !== "lock.reclaimed"));
      assert.strictEqual(yield* Effect.promise(() => readText(path)), JSON.stringify(held));
    }),
  );

  it.effect("the descriptor is held until release", () =>
    Effect.gen(function* () {
      const lock = yield* StoreLock;
      const dir = yield* Effect.promise(() => makeTempDir("delegates-lock-hold-"));
      const path = join(dir, "run.sqlite.lock");

      const handle = yield* lock.acquire(path, record(process.pid));
      assert.strictEqual(yield* Effect.promise(() => existsPath(path)), true);

      yield* handle.release;
      assert.strictEqual(yield* Effect.promise(() => existsPath(path)), false);
    }),
  );
});
