// Each test is its own entry point: it builds a fresh layer for one scenario and
// runs its effects inside it, so providing there is the pattern the rule allows.
/* oxlint-disable effecttsgo/strict-effect-provide */
import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  TurnTelemetryService,
  type TurnTelemetry,
  TurnTelemetryServiceTestLayer,
} from "./telemetry.ts";

// ---------------------------------------------------------------------------
// TurnTelemetryService — the same frozen measurements as the plain tracker
// (telemetry.test.ts), plus the session-boundary reset (D6).
// ---------------------------------------------------------------------------

const EXPECTED_TURN: TurnTelemetry = {
  tps: 142.9,
  ttftMs: 300,
  totalMs: 2900,
  inputTokens: 1200,
  outputTokens: 400,
  stallMs: 2000,
  stallCount: 1,
  rateUsdPerMTokens: 6.9,
  generationMs: 2800,
  totalTokens: 1740,
  costUsd: 0.012,
  measurementMs: 2800,
};

const EXPECTED_AGENT: TurnTelemetry = {
  tps: 128.2,
  ttftMs: 300,
  totalMs: 5000,
  inputTokens: 1500,
  outputTokens: 500,
  stallMs: 2000,
  stallCount: 1,
  rateUsdPerMTokens: 6.7,
  generationMs: 3900,
  totalTokens: 2240,
  costUsd: 0.015,
  measurementMs: 3900,
};

/**
 * pi's event payloads carry fields the tracker never reads (turn indexes,
 * entry ids, tool results). One documented cast keeps each script to the
 * fields under test, as test-support/doubles.ts does for pi types.
 */
const event = <T>(value: unknown): T => value as T;

interface ScriptedUsage {
  input: number;
  output: number;
  totalTokens: number;
  cost: number;
}

/** The assistant-message fields the tracker reads, as pi shapes them. */
const assistant = (usage: ScriptedUsage) => ({
  role: "assistant",
  usage: { ...usage, cost: { total: usage.cost } },
});

type TelemetryInput = Parameters<TurnTelemetryService["Service"]["handle"]>[0];
type Send = (instant: number, input: TelemetryInput) => TurnTelemetry | undefined;

/** Resolves the service over the test's mutable clock. */
const serviceOver = (clock: () => number) =>
  Effect.service(TurnTelemetryService).pipe(Effect.provide(TurnTelemetryServiceTestLayer(clock)));

/** The first scripted turn: one assistant message with a 2000 ms stall. */
const scriptFirstTurn = (send: Send): TurnTelemetry | undefined => {
  const message = assistant({ input: 1200, output: 400, totalTokens: 1740, cost: 0.012 });
  send(0, event({ type: "agent_start" }));
  send(100, event({ type: "turn_start" }));
  send(100, event({ type: "message_start", message }));
  send(
    400,
    event({
      type: "message_update",
      message,
      assistantMessageEvent: { type: "text_delta", delta: "Hello" },
    }),
  );
  send(
    2400,
    event({
      type: "message_update",
      message,
      assistantMessageEvent: { type: "text_delta", delta: " world" },
    }),
  );
  send(2900, event({ type: "message_end", message }));
  return send(3000, event({ type: "turn_end" }));
};

it.effect("a scripted turn yields the frozen measurement", () => {
  let now = 0;
  return Effect.gen(function* () {
    // Arrange
    const svc = yield* serviceOver(() => now);
    const send: Send = (instant, input) => {
      now = instant;
      return svc.handle(input);
    };

    // Act
    const measured = scriptFirstTurn(send);

    // Assert
    assert.deepStrictEqual(measured, EXPECTED_TURN);
  });
});

it.effect("a two-turn agent settles into one aggregate measurement", () => {
  let now = 0;
  return Effect.gen(function* () {
    // Arrange
    const svc = yield* serviceOver(() => now);
    const send: Send = (instant, input) => {
      now = instant;
      return svc.handle(input);
    };
    scriptFirstTurn(send);
    const message = assistant({ input: 300, output: 100, totalTokens: 500, cost: 0.003 });
    send(3000, event({ type: "turn_start" }));
    send(3000, event({ type: "message_start", message }));
    send(
      3100,
      event({
        type: "message_update",
        message,
        assistantMessageEvent: { type: "text_delta", delta: "second" },
      }),
    );
    send(4100, event({ type: "message_end", message }));
    send(4200, event({ type: "turn_end" }));

    // Act
    const measured = send(5000, event({ type: "agent_settled" }));

    // Assert
    assert.deepStrictEqual(measured, EXPECTED_AGENT);
  });
});

it.effect("a turn with no assistant output is not measured", () => {
  let now = 0;
  return Effect.gen(function* () {
    // Arrange
    const svc = yield* serviceOver(() => now);
    const send: Send = (instant, input) => {
      now = instant;
      return svc.handle(input);
    };
    send(0, event({ type: "agent_start" }));
    send(100, event({ type: "turn_start" }));

    // Act/Assert: neither boundary invents a measurement.
    assert.strictEqual(send(200, event({ type: "turn_end" })), undefined);
    assert.strictEqual(send(300, event({ type: "agent_settled" })), undefined);
  });
});

it.effect("a stall shorter than the threshold is not counted", () => {
  let now = 0;
  return Effect.gen(function* () {
    // Arrange: the second update arrives 900 ms after the first.
    const svc = yield* serviceOver(() => now);
    const send: Send = (instant, input) => {
      now = instant;
      return svc.handle(input);
    };
    const message = assistant({ input: 1200, output: 400, totalTokens: 1740, cost: 0.012 });
    send(0, event({ type: "agent_start" }));
    send(100, event({ type: "turn_start" }));
    send(100, event({ type: "message_start", message }));
    send(
      400,
      event({
        type: "message_update",
        message,
        assistantMessageEvent: { type: "text_delta", delta: "Hello" },
      }),
    );
    send(
      1300,
      event({
        type: "message_update",
        message,
        assistantMessageEvent: { type: "text_delta", delta: " world" },
      }),
    );
    send(2900, event({ type: "message_end", message }));

    // Act
    const measured = send(3000, event({ type: "turn_end" }));

    // Assert: the turn is still measured, without a stall.
    assert.strictEqual(measured?.stallCount, 0);
    assert.strictEqual(measured?.stallMs, 0);
    assert.ok(measured !== undefined && Number.isFinite(measured.tps));
  });
});

it.effect("a session boundary drops an open agent window (D6)", () => {
  let now = 0;
  return Effect.gen(function* () {
    // Arrange: one collected turn inside an open agent window.
    const svc = yield* serviceOver(() => now);
    const send: Send = (instant, input) => {
      now = instant;
      return svc.handle(input);
    };
    scriptFirstTurn(send);

    // Act: the session boundary resets, then a second session runs one turn.
    svc.reset();
    const message = assistant({ input: 10, output: 5, totalTokens: 15, cost: 0.001 });
    send(10_000, event({ type: "agent_start" }));
    send(10_000, event({ type: "turn_start" }));
    send(10_000, event({ type: "message_start", message }));
    send(
      10_100,
      event({
        type: "message_update",
        message,
        assistantMessageEvent: { type: "text_delta", delta: "again" },
      }),
    );
    send(10_300, event({ type: "message_end", message }));
    send(10_400, event({ type: "turn_end" }));
    const measured = send(10_500, event({ type: "agent_settled" }));

    // Assert: the settled measurement covers only the second session.
    assert.deepStrictEqual(measured, {
      tps: 16.7,
      ttftMs: 100,
      totalMs: 500,
      inputTokens: 10,
      outputTokens: 5,
      stallMs: 0,
      stallCount: 0,
      rateUsdPerMTokens: 66.67,
      generationMs: 300,
      totalTokens: 15,
      costUsd: 0.001,
      measurementMs: 300,
    });
  });
});
