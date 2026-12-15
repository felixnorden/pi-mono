/* oxlint-disable effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-string, effecttsgo/global-json-in-effect, effecttsgo/yield-in-call-argument -- a fixture asserts over plain values; the Effect-native forms add no coverage */
/* oxlint-disable effecttsgo/strict-effect-provide -- a mode fixture is provided at the test's own entry point */
import { assert, describe, it } from "@effect/vitest";
import { PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit";
import { Arbitrary, Effect, Schema } from "effect";
import { type LogSink, LogSinkServiceLayer } from "../runtime/log.ts";
import { MergePlatformLayer, PlatformServicesLayer } from "../../test-support/layer-kit.ts";
import {
  chmodPath,
  existsPath,
  join,
  makeTempDir,
  modeOf,
  writeText,
} from "../../test-support/platform.ts";
import { render, restrictSocket, sessionPathFor, sweep } from "./endpoint.ts";

// A session id and a generation are file-name components: Pi's id is a uuid and
// the generation is a pid, so the property constrains them to the same alphabet.
const pathArbitrary = Arbitrary.schema(
  Schema.Struct({
    sessionId: Schema.String.check(Schema.isMaxLength(16), Schema.isPattern(/^[A-Za-z0-9._-]+$/)),
    generation: Schema.String.check(Schema.isMaxLength(8), Schema.isPattern(/^[A-Za-z0-9._-]+$/)),
  }),
);

it.prop(
  "a derived path names the session and the generation, and two generations never share one",
  { path: pathArbitrary },
  ({ path }) => {
    const first = sessionPathFor({ ...path, sessionDir: "/tmp/sessions" });
    const second = sessionPathFor({
      ...path,
      sessionDir: "/tmp/sessions",
      generation: `${path.generation}x`,
    });

    assert.ok(first.includes(path.sessionId), first);
    assert.ok(first.includes(path.generation), first);
    assert.notStrictEqual(first, second);
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it("a Windows address is a named pipe under the platform's pipe root", () => {
  const path = sessionPathFor(
    { sessionId: "s-1", sessionDir: "/tmp/sessions", generation: "7" },
    "win32",
  );

  assert.ok(path.startsWith("\\\\.\\pipe\\"), path);
  assert.ok(path.includes("s-1") && path.includes("7"), path);
  assert.ok(!path.includes("/"), path);
});

it("a posix address is the path itself", () => {
  const path = sessionPathFor(
    { sessionId: "s-1", sessionDir: "/tmp/sessions", generation: "7" },
    "posix",
  );

  assert.strictEqual(render(path, "posix"), path);
  assert.ok(path.endsWith(".sock"), path);
});

it.effect("a unix socket is narrowed to its owner and a Windows pipe is left alone", () =>
  Effect.gen(function* () {
    if (process.platform === "win32") return;
    const dir = yield* Effect.promise(() => makeTempDir("delegates-socket-mode-"));
    const socket = join(dir, "pi-delegates-s-ws-7.sock");
    yield* Effect.promise(() => writeText(socket, ""));
    yield* Effect.promise(() => chmodPath(socket, 0o644));

    yield* restrictSocket(socket, "posix");

    assert.strictEqual(yield* Effect.promise(() => modeOf(socket)), 0o600);
    // The Windows named pipe carries no unix mode, so the branch changes nothing.
    yield* Effect.promise(() => chmodPath(socket, 0o644));
    yield* restrictSocket(socket, "win32");
    assert.strictEqual(yield* Effect.promise(() => modeOf(socket)), 0o644);
  }).pipe(Effect.provide(PlatformServicesLayer)),
);

it.effect("a socket that cannot be narrowed says so as a value", () =>
  Effect.gen(function* () {
    if (process.platform === "win32") return;
    const dir = yield* Effect.promise(() => makeTempDir("delegates-socket-absent-"));
    // A path that is not there is the failure the caller must be able to report.
    const restricted = yield* restrictSocket(join(dir, "absent.sock"), "posix");
    assert.strictEqual(restricted, false);
  }).pipe(Effect.provide(PlatformServicesLayer)),
);

describe("sweep", () => {
  const log: LogSink & { readonly lines: { code: string; fields?: unknown }[] } = {
    lines: [],
    write: (_level, code, fields) => {
      log.lines.push({ code, fields });
    },
  };

  const perTest = it.layer(MergePlatformLayer(LogSinkServiceLayer(log)), { buildPerTest: true });

  perTest("an unlinked stale socket and a reclaimed dead lock happen in one pass", (it) => {
    it.effect("both dead files are removed and both codes are logged", () =>
      Effect.gen(function* () {
        log.lines.length = 0;
        const dir = yield* Effect.promise(() => makeTempDir("delegates-endpoint-"));
        const socket = join(dir, "pi-delegates-session-999999999.sock");
        const lock = join(dir, "run.sqlite.lock");
        yield* Effect.promise(() => writeText(socket, ""));
        yield* Effect.promise(() =>
          writeText(lock, JSON.stringify({ pid: 999_999_999, generation: "1", runId: "r-1" })),
        );

        const report = yield* sweep([dir]);

        assert.deepStrictEqual(report.staleSockets, [socket]);
        assert.deepStrictEqual(report.reclaimedLocks, [lock]);
        assert.deepStrictEqual(log.lines.map((line) => line.code).sort(), [
          "lock.reclaimed",
          "socket.stale",
        ]);
        const socketGone = yield* Effect.promise(() => existsPath(socket));
        const lockGone = yield* Effect.promise(() => existsPath(lock));
        assert.strictEqual(socketGone, false);
        assert.strictEqual(lockGone, false);
      }),
    );

    it.effect("a live pid's socket and lock are left alone and nothing is logged", () =>
      Effect.gen(function* () {
        log.lines.length = 0;
        const dir = yield* Effect.promise(() => makeTempDir("delegates-endpoint-live-"));
        const socket = join(dir, `pi-delegates-session-${process.pid}.sock`);
        const lock = join(dir, "run.sqlite.lock");
        yield* Effect.promise(() => writeText(socket, ""));
        yield* Effect.promise(() =>
          writeText(lock, JSON.stringify({ pid: process.pid, generation: "1", runId: "r-1" })),
        );

        const report = yield* sweep([dir]);

        assert.deepStrictEqual(report.staleSockets, []);
        assert.deepStrictEqual(report.reclaimedLocks, []);
        assert.deepStrictEqual(log.lines, []);
        const socketThere = yield* Effect.promise(() => existsPath(socket));
        const lockThere = yield* Effect.promise(() => existsPath(lock));
        assert.strictEqual(socketThere, true);
        assert.strictEqual(lockThere, true);
      }),
    );
  });
});
