/* oxlint-disable effecttsgo/node-builtin-import -- the test reads the tree outside the runtime graph */
/* oxlint-disable effecttsgo/process-env -- these tests pin the home the runner started with, so they read the live environment */
import { afterEach, assert, it, vi } from "@effect/vitest";
import { String as EffectString } from "effect";
import { PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { pathArbitrary } from "../test-support/generators.ts";
import {
  center,
  effortColor,
  findBottomBorderIndex,
  fmtTokens,
  formatCost,
  formatCwd,
  formatDuration,
  formatModelLabel,
  formatProviderLabel,
  formatThinkingLabel,
  isEditorBorderLine,
  padRight,
  providerColor,
  sanitizeStatus,
  stressColor,
  stripAnsi,
  truncatePath,
  visibleWidth,
} from "./utils.ts";

const dirs: string[] = [];

/** The home the runner started with; a stub inside a test must not outlive it. */
const HOME_AT_MODULE_LOAD = process.env.HOME;

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("stripAnsi removes SGR and OSC sequences", () => {
  assert.strictEqual(stripAnsi("\x1b[31mred\x1b[0m"), "red");
  assert.strictEqual(stripAnsi("a\x1b]0;title\x07b"), "ab");
  // A non-SGR CSI sequence (erase line) must go too; the old regex kept it.
  assert.strictEqual(stripAnsi("a\x1b[2Kb"), "ab");
});

it("formatCwd collapses paths inside HOME and leaves others literal", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-tui-home-"));
  dirs.push(home);
  vi.stubEnv("HOME", home);
  assert.strictEqual(formatCwd(home), "~");
  assert.strictEqual(formatCwd(join(home, "dev")), `~${sep}dev`);
  assert.strictEqual(formatCwd("/etc"), "/etc");
});

it("the home override does not outlive the test that made it", () => {
  assert.strictEqual(process.env.HOME, HOME_AT_MODULE_LOAD);
});

it("truncatePath keeps the first and trailing segments", () => {
  assert.strictEqual(truncatePath("~/dev", 20), "~/dev");
  assert.strictEqual(truncatePath("~/dev/projects/pi-mono/packages/tui", 20), "~/.../packages/tui");
  assert.strictEqual(truncatePath("abcdefgh", 3), "...");
});

it("truncatePath measures wide characters in columns", () => {
  const result = truncatePath("~/界/界界界/界界", 10);
  assert.isAtMost(visibleWidth(result), 10);
  assert.ok(EffectString.includes(result, "..."));
});

it("fmtTokens uses plain digits below 1k and scales above", () => {
  assert.strictEqual(fmtTokens(999), "999");
  assert.strictEqual(fmtTokens(1500), "1.5k");
  assert.strictEqual(fmtTokens(15_000), "15k");
  assert.strictEqual(fmtTokens(2_000_000), "2.0M");
  assert.strictEqual(fmtTokens(12_000_000), "12M");
});

it("formatCost appends the currency sign only when the glyph lacks it", () => {
  assert.strictEqual(formatCost("$", 1.5), "$ 1.500");
  assert.strictEqual(formatCost("n", 1.5, 2), "n $1.50");
});

it("formatDuration clamps negatives and scales through hours", () => {
  assert.strictEqual(formatDuration(-5), "0s");
  assert.strictEqual(formatDuration(0), "0s");
  assert.strictEqual(formatDuration(1000), "1s");
  assert.strictEqual(formatDuration(59_000), "59s");
  assert.strictEqual(formatDuration(60_000), "1m 0s");
  assert.strictEqual(formatDuration(3_600_000), "1h 0m 0s");
  assert.strictEqual(formatDuration(3_723_000), "1h 2m 3s");
});

it("model, provider, and thinking labels", () => {
  assert.strictEqual(formatModelLabel(undefined), "no-model");
  assert.strictEqual(formatModelLabel({ id: "gpt" }), "gpt");
  assert.strictEqual(formatModelLabel({ provider: "openai", id: "gpt" }), "openai/gpt");
  assert.strictEqual(formatProviderLabel(undefined), "Unknown");
  assert.strictEqual(formatProviderLabel("openai"), "Openai");
  assert.strictEqual(formatThinkingLabel("off"), "thinking off");
  assert.strictEqual(formatThinkingLabel("high"), "high effort");
  assert.strictEqual(effortColor("max"), "thinkingXhigh");
});

it("threshold colors map to the expected tokens", () => {
  assert.strictEqual(stressColor(50), "accent");
  assert.strictEqual(stressColor(70), "warning");
  assert.strictEqual(stressColor(95), "error");
  assert.strictEqual(providerColor("anthropic"), "accent");
  assert.strictEqual(providerColor("openai"), "success");
  assert.strictEqual(providerColor("mystery"), "muted");
});

it("padRight and center produce the expected columns", () => {
  assert.strictEqual(padRight("ab", 5), "ab   ");
  assert.strictEqual(visibleWidth(padRight("界", 4)), 4);
  assert.strictEqual(center("ab", 6), "  ab");
});

it("sanitizeStatus strips ANSI, controls, and collapses whitespace", () => {
  assert.strictEqual(sanitizeStatus("\x1b[31m  a\n b  \x1b[0m"), "a b");
});

it("editor border detection and bottom-border lookup", () => {
  assert.strictEqual(isEditorBorderLine("────"), true);
  assert.strictEqual(isEditorBorderLine("↓ 3 more"), true);
  assert.strictEqual(isEditorBorderLine("hello"), false);
  assert.strictEqual(findBottomBorderIndex(["a", "─", "b"]), 1);
  assert.strictEqual(findBottomBorderIndex(["a", "b"]), 1);
});

it.prop(
  "truncatePath never exceeds the requested width",
  { path: pathArbitrary },
  ({ path }) => {
    assert.isAtMost(visibleWidth(truncatePath(path.path, path.maxLen)), path.maxLen);
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "truncatePath invents no character",
  { path: pathArbitrary },
  ({ path }) => {
    for (const character of truncatePath(path.path, path.maxLen)) {
      assert(character === "." || EffectString.includes(path.path, character));
    }
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);
