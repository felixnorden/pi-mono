import { assert, it } from "@effect/vitest";
import { Array as EffectArray, String as EffectString } from "effect";
import { themeDouble } from "@ftrdotdev/pi-test-kit";
import { stubChromePort } from "../test-support/doubles.ts";
import type { TelemetryConfig } from "./config.ts";
import { resolveGlyphs } from "./icons.ts";
import {
  composeNotifyLine,
  planNotify,
  TurnTelemetryTracker,
  type TurnTelemetry,
} from "./telemetry.ts";

// Identity theme: styling is a no-op so assertions read the plain text.
const theme = themeDouble();

/** Every turn-scoped quantity non-zero, so no field is hidden by its value. */
const telemetry: TurnTelemetry = {
  tps: 42.3,
  ttftMs: 400,
  totalMs: 1500,
  inputTokens: 1200,
  outputTokens: 400,
  stallMs: 3100,
  stallCount: 2,
  rateUsdPerMTokens: 3.5,
  generationMs: 1200,
  totalTokens: 1600,
  costUsd: 0.0056,
  measurementMs: 1200,
};

/** The thinned default: TPS, TTFT and stalls only. */
const defaultNotifyConfig: TelemetryConfig = {
  enabled: true,
  tps: true,
  ttft: true,
  duration: false,
  tokens: false,
  stalls: true,
  cost: false,
};

const allOnNotifyConfig: TelemetryConfig = {
  enabled: true,
  tps: true,
  ttft: true,
  duration: true,
  tokens: true,
  stalls: true,
  cost: true,
};

const notify = (config: TelemetryConfig, width: number) =>
  composeNotifyLine(telemetry, { theme, config, iconMode: "ascii", width });

/** The first pinned notify table: 30, 80 and 120 columns under the defaults. */
const NOTIFY_EXPECTED: Record<number, string> = {
  30: "» TPS 42.3 tok/s",
  80: "» TPS 42.3 tok/s | ◷ TTFT 0.4s | ⊘ stall 2x / 3.1s",
  120: "» TPS 42.3 tok/s | ◷ TTFT 0.4s | ⊘ stall 2x / 3.1s",
};

/** A port whose only meaningful fact for the notify line is its width. */
const stubPort = (width: number) => stubChromePort({ notifyWidth: () => width });

it("the default notify line keeps three fields and omits duration, tokens and cost", () => {
  // Act: compose at 80 under the thinned defaults.
  const line = notify(defaultNotifyConfig, 80);

  // Assert: exactly the three turn fields, in declaration order.
  assert.deepStrictEqual(EffectString.split(line, " | "), [
    "» TPS 42.3 tok/s",
    "◷ TTFT 0.4s",
    "⊘ stall 2x / 3.1s",
  ]);
  assert.ok(!EffectString.includes(line, "$"));
  assert.ok(!EffectString.includes(line, "↑"));
});

it("the notify line degrades by priority at narrow widths", () => {
  // Act: compose at 22, below the narrow threshold.
  const line = notify(defaultNotifyConfig, 22);

  // Assert: TPS survives, TTFT and the stall chip yield, and the line fits.
  assert.ok(EffectString.includes(line, "TPS"));
  assert.ok(!EffectString.includes(line, "TTFT"));
  assert.ok(!EffectString.includes(line, "stall"));
  assert.ok(line.length <= 22);
});

it("the declared ceiling is the default set, not a cap on configuration", () => {
  // Act: plan under the default and the all-on configuration.
  const glyphs = resolveGlyphs("ascii");
  const defaultDecisions = planNotify(telemetry, defaultNotifyConfig, 120, glyphs, theme);
  const allOnDecisions = planNotify(telemetry, allOnNotifyConfig, 120, glyphs, theme);
  const kept = (decisions: readonly { action: string }[]) =>
    EffectArray.filter(decisions, (decision) => decision.action !== "drop").length;

  // Assert: the default set is the ceiling; a user-enabled extra still shows.
  assert.strictEqual(kept(defaultDecisions), 3);
  assert.strictEqual(kept(allOnDecisions), 6);
});

it("styles the notify separators with the theme's dim token", () => {
  // Arrange: a marker theme so the dim styling is visible in the string.
  const marker = themeDouble({ fg: (color, text) => `${color}:${text}` });

  // Act: compose the default three fields at 80.
  const line = composeNotifyLine(telemetry, {
    theme: marker,
    config: defaultNotifyConfig,
    iconMode: "ascii",
    width: 80,
  });

  // Assert: the field separators carry the dim token.
  assert.ok(EffectString.includes(line, "dim: | "));
});

it("the notify width comes from the provider, not from the compositor", () => {
  // Arrange: a provider stating 24 columns; the default fields need more.
  const port = stubPort(24);

  // Act: compose with the provider's width and compare with a wide render.
  const narrow = notify(defaultNotifyConfig, port.facts.notifyWidth());
  const wide = notify(defaultNotifyConfig, 120);

  // Assert: the stub's width bounds the line and fewer fields survive.
  assert.ok(narrow.length <= 24);
  assert.ok(EffectString.split(narrow, " | ").length < EffectString.split(wide, " | ").length);
});

it("the notify table is frozen at 30/80/120 and encodes the default three fields", () => {
  // Act/Assert: the pinned rows under the thinned default.
  for (const width of [30, 80, 120] as const) {
    assert.strictEqual(notify(defaultNotifyConfig, width), NOTIFY_EXPECTED[width]);
  }
  assert.strictEqual(EffectString.split(NOTIFY_EXPECTED[80]!, " | ").length, 3);
});

it("the notify line is suppressed when its surface switch is off", () => {
  // Act/Assert: the surface switch is the only thing that empties the line.
  assert.strictEqual(notify({ ...defaultNotifyConfig, enabled: false }, 80), "");
});

// ---------------------------------------------------------------------------
// TurnTelemetryTracker — characterisation of the per-turn and per-agent
// measurements (D1). The clock is the test's input: every scripted event
// carries its instant, so each table is exact and deterministic.
// ---------------------------------------------------------------------------

/** The frozen measurement of the single scripted turn below. */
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

/** The frozen aggregate of the two-turn agent below. */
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

type TelemetryInput = Parameters<TurnTelemetryTracker["handle"]>[0];
type Send = (instant: number, input: TelemetryInput) => TurnTelemetry | undefined;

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

const trackerScript = () => {
  let now = 0;
  const tracker = new TurnTelemetryTracker(() => now);
  const send: Send = (instant, input) => {
    now = instant;
    return tracker.handle(input);
  };
  return send;
};

it("a scripted turn yields the frozen measurement", () => {
  // Arrange: the mutable clock is the input; the script advances it.
  const send = trackerScript();

  // Act
  const measured = scriptFirstTurn(send);

  // Assert
  assert.deepStrictEqual(measured, EXPECTED_TURN);
});

it("a two-turn agent settles into one aggregate measurement", () => {
  // Arrange: the first turn, then a second whose tokens differ.
  const send = trackerScript();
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

it("a turn with no assistant output is not measured", () => {
  // Arrange
  const send = trackerScript();
  send(0, event({ type: "agent_start" }));
  send(100, event({ type: "turn_start" }));

  // Act/Assert: neither boundary invents a measurement.
  assert.strictEqual(send(200, event({ type: "turn_end" })), undefined);
  assert.strictEqual(send(300, event({ type: "agent_settled" })), undefined);
});

it("a stall shorter than the threshold is not counted", () => {
  // Arrange: the second update arrives 900 ms after the first.
  const send = trackerScript();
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
