import { passthroughTheme, themeDouble } from "@ftrdotdev/pi-test-kit";
import { Record as EffectRecord } from "effect";
import { expect, it } from "@effect/vitest";

it("the theme double covers the members the footer, header and overlay subjects read", () => {
  expect(passthroughTheme.fg("accent", "text")).toBe("text");
  expect(passthroughTheme.bg("userMessageBg", "text")).toBe("text");
  expect(passthroughTheme.bold("text")).toBe("text");
  expect(passthroughTheme.strikethrough("text")).toBe("text");
  expect(passthroughTheme.style("text", {})).toBe("text");
  expect(EffectRecord.has(passthroughTheme as Readonly<Record<string, unknown>>, "inverse")).toBe(
    false,
  );
});

it("themeDouble states the members a subject reads beyond the passthrough set", () => {
  expect(themeDouble().bold("*")).toBe("*");
  expect(themeDouble({ bold: (text) => `*${text}*` }).bold("x")).toBe("*x*");
  expect(themeDouble({ inverse: (text) => `[${text}]` }).inverse("x")).toBe("[x]");
});
