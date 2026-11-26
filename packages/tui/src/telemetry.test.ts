import { assert, it } from "@effect/vitest";
import { themeDouble } from "@ftrdotdev/pi-test-kit";
import { stubChromePort } from "../test-support/doubles.ts";
import type { TelemetryConfig } from "./config.ts";
import { resolveGlyphs } from "./icons.ts";
import { composeNotifyLine, planNotify, type TurnTelemetry } from "./telemetry.ts";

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
  assert.deepStrictEqual(line.split(" | "), [
    "» TPS 42.3 tok/s",
    "◷ TTFT 0.4s",
    "⊘ stall 2x / 3.1s",
  ]);
  assert.ok(!line.includes("$"));
  assert.ok(!line.includes("↑"));
});

it("the notify line degrades by priority at narrow widths", () => {
  // Act: compose at 22, below the narrow threshold.
  const line = notify(defaultNotifyConfig, 22);

  // Assert: TPS survives, TTFT and the stall chip yield, and the line fits.
  assert.ok(line.includes("TPS"));
  assert.ok(!line.includes("TTFT"));
  assert.ok(!line.includes("stall"));
  assert.ok(line.length <= 22);
});

it("the declared ceiling is the default set, not a cap on configuration", () => {
  // Act: plan under the default and the all-on configuration.
  const glyphs = resolveGlyphs("ascii");
  const defaultDecisions = planNotify(telemetry, defaultNotifyConfig, 120, glyphs, theme);
  const allOnDecisions = planNotify(telemetry, allOnNotifyConfig, 120, glyphs, theme);
  const kept = (decisions: readonly { action: string }[]) =>
    decisions.filter((decision) => decision.action !== "drop").length;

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
  assert.ok(line.includes("dim: | "));
});

it("the notify width comes from the provider, not from the compositor", () => {
  // Arrange: a provider stating 24 columns; the default fields need more.
  const port = stubPort(24);

  // Act: compose with the provider's width and compare with a wide render.
  const narrow = notify(defaultNotifyConfig, port.facts.notifyWidth());
  const wide = notify(defaultNotifyConfig, 120);

  // Assert: the stub's width bounds the line and fewer fields survive.
  assert.ok(narrow.length <= 24);
  assert.ok(narrow.split(" | ").length < wide.split(" | ").length);
});

it("the notify table is frozen at 30/80/120 and encodes the default three fields", () => {
  // Act/Assert: the pinned rows under the thinned default.
  for (const width of [30, 80, 120] as const) {
    assert.strictEqual(notify(defaultNotifyConfig, width), NOTIFY_EXPECTED[width]);
  }
  assert.strictEqual(NOTIFY_EXPECTED[80]!.split(" | ").length, 3);
});

it("the notify line is suppressed when its surface switch is off", () => {
  // Act/Assert: the surface switch is the only thing that empties the line.
  assert.strictEqual(notify({ ...defaultNotifyConfig, enabled: false }, 80), "");
});
