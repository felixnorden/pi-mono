// Each test is its own entry point: it builds a fresh layer for one scenario and
// runs its effects inside it, so providing there is the pattern the rule allows.
/* oxlint-disable effecttsgo/strict-effect-provide */
import { assert, it, vi } from "@effect/vitest";
import { themeDouble } from "@ftrdotdev/pi-test-kit";
import { headerCtxDouble, stubChromePort } from "../../test-support/doubles.ts";
import {
  Array as EffectArray,
  Effect,
  Record as EffectRecord,
  String as EffectString,
} from "effect";
import { VERSION, type Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { ChromePort } from "../chrome/port.ts";
import { HeaderRenderService, installHeader, resetScreenClearMemory } from "./header.ts";

// Pixel parity: the header renders byte-identically through makeBorderedBox.
// The header is deterministic (no Random draw, no tips panel), so the table
// needs no seed.
const plainTheme = themeDouble({ bold: (text) => `*${text}*` });

const REAL_PROCESS = process;
const REAL_STDOUT = process.stdout;
const REAL_IS_TTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");

/** A port whose only meaningful fact for the header is its theme. */
const headerPort = (theme: Theme): ChromePort => stubChromePort({ theme: () => theme });

const WIDTHS = [24, 30, 40, 60, 80, 100, 120];
const FROZEN_VERSION = "v1.5.0";

const EXPECTED: Record<string, string[]> = {
  24: [
    "╭─── Pi v1.5.0 ────────╮",
    "│                      │",
    "│                      │",
    "│     █████████        │",
    "│     ███   ███        │",
    "│     ██████   ███     │",
    "│     ███      ███     │",
    "│                      │",
    "│*Let's make some Pi\u001b[0m...\u001b[0m│",
    "╰──────────────────────╯",
  ],
  30: [
    "╭─── Pi v1.5.0 ──────────────╮",
    "│                            │",
    "│                            │",
    "│        █████████           │",
    "│        ███   ███           │",
    "│        ██████   ███        │",
    "│        ███      ███        │",
    "│                            │",
    "│  *Let's make some Pi(e)*   │",
    "╰────────────────────────────╯",
  ],
  40: [
    "╭─── Pi v1.5.0 ────────────────────────╮",
    "│                                      │",
    "│                                      │",
    "│             █████████                │",
    "│             ███   ███                │",
    "│             ██████   ███             │",
    "│             ███      ███             │",
    "│                                      │",
    "│       *Let's make some Pi(e)*        │",
    "╰──────────────────────────────────────╯",
  ],
  60: [
    "╭─── Pi v1.5.0 ────────────────────────────────────────────╮",
    "│                                                          │",
    "│                                                          │",
    "│                       █████████                          │",
    "│                       ███   ███                          │",
    "│                       ██████   ███                       │",
    "│                       ███      ███                       │",
    "│                                                          │",
    "│                 *Let's make some Pi(e)*                  │",
    "╰──────────────────────────────────────────────────────────╯",
  ],
  80: [
    "╭─── Pi v1.5.0 ────────────────────────────────────────────────────────────────╮",
    "│                                                                              │",
    "│                                                                              │",
    "│                                 █████████                                    │",
    "│                                 ███   ███                                    │",
    "│                                 ██████   ███                                 │",
    "│                                 ███      ███                                 │",
    "│                                                                              │",
    "│                           *Let's make some Pi(e)*                            │",
    "╰──────────────────────────────────────────────────────────────────────────────╯",
  ],
  100: [
    "╭─── Pi v1.5.0 ────────────────────────────────────────────────────────────────────────────────────╮",
    "│                                                                                                  │",
    "│                                                                                                  │",
    "│                                           █████████                                              │",
    "│                                           ███   ███                                              │",
    "│                                           ██████   ███                                           │",
    "│                                           ███      ███                                           │",
    "│                                                                                                  │",
    "│                                     *Let's make some Pi(e)*                                      │",
    "╰──────────────────────────────────────────────────────────────────────────────────────────────────╯",
  ],
  120: [
    "╭─── Pi v1.5.0 ────────────────────────────────────────────────────────────────────────────────────────────────────────╮",
    "│                                                                                                                      │",
    "│                                                                                                                      │",
    "│                                                     █████████                                                        │",
    "│                                                     ███   ███                                                        │",
    "│                                                     ██████   ███                                                     │",
    "│                                                     ███      ███                                                     │",
    "│                                                                                                                      │",
    "│                                               *Let's make some Pi(e)*                                                │",
    "╰──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────╯",
  ],
};

// The header prints the installed pi version. Rewrite the frozen tables so a pi
// dependency bump does not break pixel parity. A version of a different length
// changes the top-border padding, so restore each boxed row to its frozen width
// by adding or removing trailing dashes before the closing corner.
for (const [width, lines] of EffectRecord.toEntries(EXPECTED)) {
  EXPECTED[width] = EffectArray.map(lines, (line) => {
    if (!EffectString.includes(line, FROZEN_VERSION)) return line;
    let next = EffectString.replaceAll(line, FROZEN_VERSION, `v${VERSION}`);
    if (!EffectString.endsWith(next, "\u256e")) return next;
    while (next.length < line.length) next = `${EffectString.slice(next, 0, -1)}\u2500\u256e`;
    while (next.length > line.length) next = `${EffectString.slice(next, 0, -2)}\u256e`;
    return next;
  });
}

for (const width of WIDTHS) {
  it.effect(`renders the boxed header identically at width ${width}`, () =>
    Effect.gen(function* () {
      const svc = yield* HeaderRenderService;
      const rendered = yield* svc.render(width);
      assert.deepStrictEqual(rendered, EXPECTED[String(width)]);
    }).pipe(Effect.provide(HeaderRenderService.layer(headerPort(plainTheme)))),
  );
}

it.effect("the header renders no fact other than its version", () =>
  Effect.gen(function* () {
    // Arrange: the layer with a model name and a cwd the footer owns.
    const svc = yield* HeaderRenderService;

    // Act: render at 80.
    const lines = yield* svc.render(80);
    const joined = EffectArray.join(lines, "\n");

    // Assert: none of the footer's facts appear, and the version does.
    assert.ok(!EffectString.includes(joined, "anthropic"));
    assert.ok(!EffectString.includes(joined, "claude-sonnet-4"));
    assert.ok(!EffectString.includes(joined, "/projects/pi-mono"));
    assert.ok(!EffectString.includes(joined, "thinking"));
    assert.ok(!EffectString.includes(joined, "/scoped-models"));
    assert.ok(EffectString.includes(joined, `Pi v${VERSION}`));
  }).pipe(Effect.provide(HeaderRenderService.layer(headerPort(plainTheme)))),
);

it.effect("the header renders from the port's theme", () => {
  // Arrange: a marker theme that labels accent and bold text.
  const markerTheme = themeDouble({
    fg: (color, text) => `${color}:${text}`,
    bold: (text) => `*${text}*`,
  });

  return Effect.gen(function* () {
    const svc = yield* HeaderRenderService;

    // Act: render at 60.
    const lines = yield* svc.render(60);

    // Assert: the title carries the port theme's bold marker; the footer's
    // model fact stays absent.
    assert.ok(EffectString.includes(lines[8]!, "*Let's make some Pi(e)*"));
    assert.ok(EffectString.includes(lines[0]!, "accent:"));
    assert.ok(!EffectString.includes(EffectArray.join(lines, "\n"), "anthropic"));
  }).pipe(Effect.provide(HeaderRenderService.layer(headerPort(markerTheme))));
});

it.effect("the header box is 10 rows at every width at or above 24", () =>
  Effect.gen(function* () {
    const svc = yield* HeaderRenderService;

    for (const width of WIDTHS) {
      if (width < 24) continue;
      const lines = yield* svc.render(width);
      assert.strictEqual(lines.length, 10, `width ${width}: row count`);
      assert.ok(EffectString.startsWith(lines[0]!, "╭─"), `width ${width}: top border`);
      assert.ok(
        EffectString.includes(lines[0]!, `Pi v${VERSION}`),
        `width ${width}: version label`,
      );
      assert.ok(
        EffectString.startsWith(lines[lines.length - 1]!, "\u2570"),
        `width ${width}: bottom border`,
      );
      for (const line of lines) {
        assert.strictEqual(visibleWidth(line), width, `width ${width}: line width`);
      }
    }
  }).pipe(Effect.provide(HeaderRenderService.layer(headerPort(plainTheme)))),
);

it.effect("the header is deterministic without a seed", () =>
  Effect.gen(function* () {
    const svc = yield* HeaderRenderService;
    const first = yield* svc.render(80);
    const second = yield* svc.render(80);
    assert.deepStrictEqual(first, second);
  }).pipe(Effect.provide(HeaderRenderService.layer(headerPort(plainTheme)))),
);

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

  const cleanup = installHeader(mountCtx, headerPort(plainTheme));

  assert.strictEqual(typeof captured, "function");
  const componentA = captured!({ mode: "fullscreen" }, plainTheme) as {
    render: (width: number) => string[];
  };
  const linesA = componentA.render(80);

  // Re-mount swaps the slot to a fresh component; both render the same box.
  const componentB = captured!({ mode: "fullscreen" }, plainTheme) as {
    render: (width: number) => string[];
  };
  assert.notStrictEqual(componentA, componentB);
  const linesB = componentB.render(80);

  // The seam is deterministic: the remount renders the frozen table exactly.
  assert.deepStrictEqual(linesA, EXPECTED[80]);
  assert.deepStrictEqual(linesB, EXPECTED[80]);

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

  installHeader(mountCtx, headerPort(plainTheme));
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
