import { assert, it, vi } from "@effect/vitest";
import { themeDouble } from "@ftrdotdev/pi-test-kit";
import { headerCtxDouble, headerPiDouble } from "../../test-support/doubles.ts";
import { Effect, Random } from "effect";
import { VERSION } from "@earendil-works/pi-coding-agent";
import { HeaderRenderService, installHeader, resetScreenClearMemory } from "./header.ts";

// Pixel parity: the header must render byte-identically through makeBorderedBox
// as it did with its hand-rolled box (captured before the refactor). The tips
// shuffle draws from Effect's Random service, so every construction in this
// file runs under a fixed seed to keep the tips cells — and therefore the
// frozen tables — deterministic.
const plainTheme = themeDouble({ bold: (text) => `*${text}*` });

const REAL_PROCESS = process;
const REAL_STDOUT = process.stdout;
const REAL_IS_TTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");

const pi = headerPiDouble({
  getCommands: () => [
    { name: "tui" },
    { name: "settings" },
    { name: "model" },
    { name: "preview" },
  ],
  getThinkingLevel: () => "off",
});

const ctx = headerCtxDouble({
  model: { provider: "anthropic", id: "claude-sonnet-4" },
  cwd: "/projects/pi-mono/packages/tui",
  ui: { theme: plainTheme },
});

const TIPS_SEED = "pixel-parity";

const EXPECTED: Record<string, string[]> = {
  20: ["Pi v0.84.4"],
  24: [
    "\u256d\u2500\u2500\u2500 Pi v0.84.4 \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u256e",
    "\u2502                      \u2502",
    "\u2502                      \u2502",
    "\u2502     \u2588\u2588\u2588\u2588\u2588\u2588\u2588\u2588\u2588        \u2502",
    "\u2502     \u2588\u2588\u2588   \u2588\u2588\u2588        \u2502",
    "\u2502     \u2588\u2588\u2588\u2588\u2588\u2588   \u2588\u2588\u2588     \u2502",
    "\u2502     \u2588\u2588\u2588      \u2588\u2588\u2588     \u2502",
    "\u2502                      \u2502",
    "\u2502*Let's make some Pi\u001b[0m...\u001b[0m\u2502",
    "\u2502anthropic/claude-so\u001b[0m...\u001b[0m\u2502",
    "\u2502/projects/pi-mono/p\u001b[0m...\u001b[0m\u2502",
    "\u2570\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u256f",
  ],
  30: [
    "\u256d\u2500\u2500\u2500 Pi v0.84.4 \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u256e",
    "\u2502                            \u2502",
    "\u2502                            \u2502",
    "\u2502        \u2588\u2588\u2588\u2588\u2588\u2588\u2588\u2588\u2588           \u2502",
    "\u2502        \u2588\u2588\u2588   \u2588\u2588\u2588           \u2502",
    "\u2502        \u2588\u2588\u2588\u2588\u2588\u2588   \u2588\u2588\u2588        \u2502",
    "\u2502        \u2588\u2588\u2588      \u2588\u2588\u2588        \u2502",
    "\u2502                            \u2502",
    "\u2502  *Let's make some Pi(e)*   \u2502",
    "\u2502anthropic/claude-sonnet-4\u001b[0m...\u001b[0m\u2502",
    "\u2502/projects/pi-mono/package\u001b[0m...\u001b[0m\u2502",
    "\u2570\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u256f",
  ],
  40: [
    "\u256d\u2500\u2500\u2500 Pi v0.84.4 \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u256e",
    "\u2502                                      \u2502",
    "\u2502                                      \u2502",
    "\u2502             \u2588\u2588\u2588\u2588\u2588\u2588\u2588\u2588\u2588                \u2502",
    "\u2502             \u2588\u2588\u2588   \u2588\u2588\u2588                \u2502",
    "\u2502             \u2588\u2588\u2588\u2588\u2588\u2588   \u2588\u2588\u2588             \u2502",
    "\u2502             \u2588\u2588\u2588      \u2588\u2588\u2588             \u2502",
    "\u2502                                      \u2502",
    "\u2502       *Let's make some Pi(e)*        \u2502",
    "\u2502anthropic/claude-sonnet-4 \u00b7 thinkin\u001b[0m...\u001b[0m\u2502",
    "\u2502    /projects/pi-mono/packages/tui    \u2502",
    "\u2570\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u256f",
  ],
  60: [
    "\u256d\u2500\u2500\u2500 Pi v0.84.4 \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u256e",
    "\u2502                                        \u2502                 \u2502",
    "\u2502                                        \u2502 *Welcome*       \u2502",
    "\u2502             \u2588\u2588\u2588\u2588\u2588\u2588\u2588\u2588\u2588                  \u2502 Ask Pi anything \u2502",
    "\u2502             \u2588\u2588\u2588   \u2588\u2588\u2588                  \u2502 \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2502",
    "\u2502             \u2588\u2588\u2588\u2588\u2588\u2588   \u2588\u2588\u2588               \u2502 *Commands*      \u2502",
    "\u2502             \u2588\u2588\u2588      \u2588\u2588\u2588               \u2502 /tui            \u2502",
    "\u2502                                        \u2502 /copy           \u2502",
    "\u2502        *Let's make some Pi(e)*         \u2502 /logout         \u2502",
    "\u2502anthropic/claude-sonnet-4 \u00b7 thinking\u001b[0m...\u001b[0m \u2502 /scoped-models  \u2502",
    "\u2502    /projects/pi-mono/packages/tui      \u2502                 \u2502",
    "\u2570\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u256f",
  ],
  80: [
    "\u256d\u2500\u2500\u2500 Pi v0.84.4 \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u256e",
    "\u2502                                                      \u2502                       \u2502",
    "\u2502                                                      \u2502 *Welcome*             \u2502",
    "\u2502                    \u2588\u2588\u2588\u2588\u2588\u2588\u2588\u2588\u2588                         \u2502 Ask Pi anything       \u2502",
    "\u2502                    \u2588\u2588\u2588   \u2588\u2588\u2588                         \u2502 \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2502",
    "\u2502                    \u2588\u2588\u2588\u2588\u2588\u2588   \u2588\u2588\u2588                      \u2502 *Commands*            \u2502",
    "\u2502                    \u2588\u2588\u2588      \u2588\u2588\u2588                      \u2502 /tui                  \u2502",
    "\u2502                                                      \u2502 /copy                 \u2502",
    "\u2502               *Let's make some Pi(e)*                \u2502 /logout               \u2502",
    "\u2502      anthropic/claude-sonnet-4 \u00b7 thinking off        \u2502 /scoped-models        \u2502",
    "\u2502           /projects/pi-mono/packages/tui             \u2502                       \u2502",
    "\u2570\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u256f",
  ],
  100: [
    "\u256d\u2500\u2500\u2500 Pi v0.84.4 \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u256e",
    "\u2502                                                                     \u2502                            \u2502",
    "\u2502                                                                     \u2502 *Welcome*                  \u2502",
    "\u2502                            \u2588\u2588\u2588\u2588\u2588\u2588\u2588\u2588\u2588                                \u2502 Ask Pi anything            \u2502",
    "\u2502                            \u2588\u2588\u2588   \u2588\u2588\u2588                                \u2502 \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500     \u2502",
    "\u2502                            \u2588\u2588\u2588\u2588\u2588\u2588   \u2588\u2588\u2588                             \u2502 *Commands*                 \u2502",
    "\u2502                            \u2588\u2588\u2588      \u2588\u2588\u2588                             \u2502 /tui                       \u2502",
    "\u2502                                                                     \u2502 /copy                      \u2502",
    "\u2502                      *Let's make some Pi(e)*                        \u2502 /logout                    \u2502",
    "\u2502              anthropic/claude-sonnet-4 \u00b7 thinking off               \u2502 /scoped-models             \u2502",
    "\u2502                   /projects/pi-mono/packages/tui                    \u2502                            \u2502",
    "\u2570\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u256f",
  ],
  120: [
    "\u256d\u2500\u2500\u2500 Pi v0.84.4 \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u256e",
    "\u2502                                                                                        \u2502                             \u2502",
    "\u2502                                                                                        \u2502 *Welcome*                   \u2502",
    "\u2502                                     \u2588\u2588\u2588\u2588\u2588\u2588\u2588\u2588\u2588                                          \u2502 Ask Pi anything             \u2502",
    "\u2502                                     \u2588\u2588\u2588   \u2588\u2588\u2588                                          \u2502 \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500      \u2502",
    "\u2502                                     \u2588\u2588\u2588\u2588\u2588\u2588   \u2588\u2588\u2588                                       \u2502 *Commands*                  \u2502",
    "\u2502                                     \u2588\u2588\u2588      \u2588\u2588\u2588                                       \u2502 /tui                        \u2502",
    "\u2502                                                                                        \u2502 /copy                       \u2502",
    "\u2502                                *Let's make some Pi(e)*                                 \u2502 /logout                     \u2502",
    "\u2502                       anthropic/claude-sonnet-4 \u00b7 thinking off                         \u2502 /scoped-models              \u2502",
    "\u2502                            /projects/pi-mono/packages/tui                              \u2502                             \u2502",
    "\u2570\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u256f",
  ],
};

// The header prints the installed pi version. Rewrite the frozen tables so a pi
// dependency bump does not break pixel parity. A version of a different length
// changes the top-border padding, so restore each boxed row to its frozen width
// by adding or removing trailing dashes before the closing corner.
const FROZEN_VERSION = "v0.84.4";
for (const [width, lines] of Object.entries(EXPECTED)) {
  EXPECTED[width] = lines.map((line) => {
    if (!line.includes(FROZEN_VERSION)) return line;
    let next = line.replaceAll(FROZEN_VERSION, `v${VERSION}`);
    if (!next.endsWith("\u256e")) return next;
    while (next.length < line.length) next = `${next.slice(0, -1)}\u2500\u256e`;
    while (next.length > line.length) next = `${next.slice(0, -2)}\u256e`;
    return next;
  });
}

// Each width renders through the service layer entry under the fixed seed.
for (const width of Object.keys(EXPECTED)) {
  it.effect(`renders the boxed header identically at width ${width}`, () =>
    Effect.gen(function* () {
      const svc = yield* HeaderRenderService;
      assert.deepStrictEqual(yield* svc.render(Number(width)), EXPECTED[width]);
    }).pipe(Effect.provide(HeaderRenderService.make(pi, ctx)), Random.withSeed(TIPS_SEED)),
  );
}

it.effect("header tips are fixed at service build while live inputs are re-read per run", () => {
  let thinking = "off";
  const mutablePi = headerPiDouble({
    getCommands: () => [
      { name: "tui" },
      { name: "settings" },
      { name: "model" },
      { name: "preview" },
    ],
    getThinkingLevel: () => thinking,
  });
  const mutableCtx = headerCtxDouble({
    model: { provider: "anthropic", id: "claude-sonnet-4" },
    cwd: "/projects/pi-mono/packages/tui",
    ui: { theme: plainTheme },
  });
  const layer = HeaderRenderService.make(mutablePi, mutableCtx);

  return Effect.gen(function* () {
    const svc = yield* HeaderRenderService;
    const first = yield* svc.render(60);
    thinking = "high";
    (mutableCtx as { cwd: string }).cwd = "/workspace/elsewhere";
    const second = yield* svc.render(60);

    // The tips cells (everything after the column separator) are frozen at
    // service build: identical across both runs, including the four slash
    // commands. The left cells re-read live inputs per run.
    // Row shape: rail │ LEFT cell │ tips cell │ rail — the tips cell is the
    // second split part after the rail-separated LEFT cell.
    const tipsCells = (lines: readonly string[]) =>
      lines.map((line) => {
        const parts = line.split("│");
        const cell = parts.length >= 3 ? parts[2] : undefined;
        return cell?.trim() ?? "";
      });
    assert.deepStrictEqual(tipsCells(second), tipsCells(first));
    assert.deepStrictEqual(tipsCells(first).slice(6, 10), [
      "/tui",
      "/copy",
      "/logout",
      "/scoped-models",
    ]);

    // Live re-reads per run: the model/thinking row (index 9) and the cwd row
    // (index 10) change when the fake live inputs change.
    assert.notStrictEqual(second[9], first[9]);
    assert.notStrictEqual(second[10], first[10]);
  }).pipe(Effect.provide(layer), Random.withSeed(TIPS_SEED));
});

it("installHeader registers a closure component at mount and unregisters on cleanup", () => {
  let captured: ((tui: unknown, theme: unknown) => unknown) | undefined;
  let unregistered = false;
  const mountCtx = headerCtxDouble({
    model: { provider: "anthropic", id: "claude-sonnet-4" },
    cwd: "/projects/pi-mono/packages/tui",
    ui: {
      theme: plainTheme,
      setHeader(factory: ((tui: unknown, theme: unknown) => unknown) | undefined) {
        captured = factory;
        if (factory === undefined) unregistered = true;
      },
    },
  });

  const cleanup = installHeader(pi, mountCtx);

  assert.strictEqual(typeof captured, "function");
  const componentA = captured!({ mode: "fullscreen" }, plainTheme) as {
    render: (width: number) => string[];
  };
  const linesA = componentA.render(80);

  // Re-mount swaps the slot to a fresh component; both render the header.
  const componentB = captured!({ mode: "fullscreen" }, plainTheme) as {
    render: (width: number) => string[];
  };
  assert.notStrictEqual(componentA, componentB);
  const linesB = componentB.render(80);

  // The seam uses the ambient Random service for the tips shuffle, so only
  // the tips cells of rows 6-9 are non-deterministic. Everything else must be
  // byte-identical to the frozen table: borders, logo rows, title, and the
  // empty rail rows.
  const expected80 = EXPECTED[80]!;
  for (const [label, lines] of [
    ["first mount", linesA],
    ["remount", linesB],
  ] as const) {
    assert.strictEqual(lines.length, expected80.length, `${label}: line count`);
    for (const i of [0, 1, 2, 3, 4, 5, 10, 11]) {
      assert.deepStrictEqual(lines[i], expected80[i], `${label}: row ${i}`);
    }
  }

  cleanup();
  assert.strictEqual(unregistered, true);
  assert.strictEqual(captured, undefined);
});

/** Mount context that captures the header factory pi would invoke. */
const captureMountCtx = (
  onFactory: (factory: ((tui: unknown, theme: unknown) => unknown) | undefined) => void,
) =>
  headerCtxDouble({
    model: { provider: "anthropic", id: "claude-sonnet-4" },
    cwd: "/projects/pi-mono/packages/tui",
    ui: {
      theme: plainTheme,
      setHeader(factory: ((tui: unknown, theme: unknown) => unknown) | undefined) {
        onFactory(factory);
      },
    },
  });

it("clears the screen once per process, and only in regular mode", () => {
  const written: unknown[] = [];
  const fakeStdout = {
    isTTY: true,
    write: (chunk: unknown) => {
      written.push(chunk);
      return true;
    },
  };
  vi.stubGlobal(
    "process",
    Object.create(process, { stdout: { value: fakeStdout, configurable: true } }),
  );

  resetScreenClearMemory();
  let captured: ((tui: unknown, theme: unknown) => unknown) | undefined;
  const mountCtx = captureMountCtx((factory) => {
    captured = factory;
  });

  installHeader(pi, mountCtx);
  captured!({ mode: "fullscreen" }, plainTheme);
  assert.strictEqual(written.length, 0, "fullscreen must not clear");

  captured!({ mode: "regular" }, plainTheme);
  assert.deepStrictEqual(written[0], "\x1b[2J\x1b[H");

  // A reload re-mounts in regular mode while pi-tui still holds the
  // previous lines. The once guard must keep it from writing escape codes
  // behind the renderer's back (the blank-widget regression).
  captured!({ mode: "regular" }, plainTheme);
  assert.strictEqual(written.length, 1, "re-mount must not clear again");

  resetScreenClearMemory();
});

it("the faked terminal does not outlive the test that made it", () => {
  assert.strictEqual(process, REAL_PROCESS);
  assert.strictEqual(process.stdout, REAL_STDOUT);
  assert.deepStrictEqual(Object.getOwnPropertyDescriptor(process.stdout, "isTTY"), REAL_IS_TTY);
  // oxlint-disable-next-line typescript/unbound-method -- identity check only.
  assert.strictEqual(vi.isMockFunction(process.stdout.write), false);
});
