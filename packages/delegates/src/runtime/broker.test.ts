/* oxlint-disable effecttsgo/prefer-effect-array, effecttsgo/strict-effect-provide -- a fixture inspects plain arrays and builds one broker layer per host double */
import { assert, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { Broker, type ParkNotice, BrokerLayer } from "./broker.ts";
import { type LogSink, LogSinkServiceLayer } from "./log.ts";

const log: LogSink & { readonly lines: { code: string; fields?: unknown }[] } = {
  lines: [],
  write: (_level, code, fields) => {
    log.lines.push({ code, fields });
  },
};

const appFor = (options: { readonly notify?: (message: string) => void }) =>
  BrokerLayer(options).pipe(Layer.provideMerge(LogSinkServiceLayer(log)));

const reset = () => {
  log.lines.length = 0;
};

it.effect("one host notice is posted when a gate is new", () => {
  const notices: string[] = [];
  const app = appFor({ notify: (message) => notices.push(message) });
  return Effect.gen(function* () {
    reset();
    const broker = yield* Broker;
    const notice: ParkNotice = { kind: "gate", runId: "run-1", gate: "vault-access" };

    yield* broker.announcePark(notice);
    yield* broker.announcePark(notice);

    assert.deepStrictEqual(notices, ["Run run-1 waits for gate vault-access."]);
  }).pipe(Effect.provide(app), Effect.scoped);
});

it.effect("a request notice names its id and is posted once", () => {
  const notices: string[] = [];
  const app = appFor({ notify: (message) => notices.push(message) });
  return Effect.gen(function* () {
    reset();
    const broker = yield* Broker;

    yield* broker.announcePark({ kind: "request", runId: "run-1", requestId: "req-1" });
    yield* broker.announcePark({ kind: "request", runId: "run-1", requestId: "req-1" });

    assert.deepStrictEqual(notices, ["Run run-1 waits for request req-1."]);
  }).pipe(Effect.provide(app), Effect.scoped);
});

it.effect("a refused host call is logged once and never fails the run", () => {
  const app = appFor({
    notify: () => {
      throw new Error("no host");
    },
  });
  return Effect.gen(function* () {
    reset();
    const broker = yield* Broker;

    yield* broker.announcePark({ kind: "gate", runId: "run-1", gate: "vault-access" });

    const failed = log.lines.filter((line) => line.code === "host.call_failed");
    assert.strictEqual(failed.length, 1);
  }).pipe(Effect.provide(app), Effect.scoped);
});

it.effect("a broker without a host posts nothing and logs nothing", () => {
  const app = appFor({});
  return Effect.gen(function* () {
    reset();
    const broker = yield* Broker;

    yield* broker.announcePark({ kind: "gate", runId: "run-1", gate: "vault-access" });

    assert.deepStrictEqual(log.lines, []);
  }).pipe(Effect.provide(app), Effect.scoped);
});
