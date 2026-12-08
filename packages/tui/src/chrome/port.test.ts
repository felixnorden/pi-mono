// Each test is its own entry point: it builds a fresh layer for one scenario and
// runs its effects inside it, so providing there is the pattern the rule allows.
/* oxlint-disable effecttsgo/strict-effect-provide */
import { assert, beforeEach, it, vi } from "@effect/vitest";
import { themeDouble } from "@ftrdotdev/pi-test-kit";
/* oxlint-disable-next-line effecttsgo/node-builtin-import -- the test reads the tree outside the runtime graph */
import { readFileSync } from "node:fs";
import { Effect, Option, String as EffectString } from "effect";
import { footerCtxDouble, stubChromePort } from "../../test-support/doubles.ts";
import { ActivityTracker } from "../activity.ts";
import { GitStatus } from "../commands/git-status.ts";
import { DEFAULT_CONFIG, type TuiConfig } from "../config.ts";
import { invalidateUsageCache, type UsageTotals } from "../state.ts";
import { FooterRenderService } from "../ui/footer.ts";
import type { ChromeFacts, ChromePort } from "./port.ts";
import { makePlainChromeProvider } from "./port.ts";

const plainTheme = themeDouble();

const ZERO_TOTALS: UsageTotals = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: 0,
  latestCacheHitRate: undefined,
};

const onlyCwdConfig: TuiConfig = {
  ...DEFAULT_CONFIG,
  footerSegments: {
    cwd: true,
    gitBranch: false,
    gitStatus: false,
    gitCommit: false,
    runtime: false,
    context: false,
    tokens: false,
    cost: false,
    extensionStatuses: false,
  },
};

/** A `ChromePort` for the service tests, with the cwd-only config default. */
const stubPort = (overrides: Partial<ChromeFacts> = {}): ChromePort =>
  stubChromePort({ config: () => onlyCwdConfig, ...overrides });

// The usage cache is a single module slot, so every test starts empty.
beforeEach(() => invalidateUsageCache());

it.effect("the footer renders from the port, not from module state", () => {
  // Arrange: a port whose cwd and usage getters are spies.
  const cwd = vi.fn(() => "/port/only");
  const usage = vi.fn(() => ZERO_TOTALS);
  const port = stubPort({ cwd, usage });

  return Effect.gen(function* () {
    const svc = yield* FooterRenderService;

    // Act: render through the service.
    const lines = yield* svc.render(80);

    // Assert: the line came from the port's getters, each read once.
    assert.ok(EffectString.includes(lines[0]!, "/port/only"));
    assert.strictEqual(cwd.mock.calls.length, 1);
    assert.strictEqual(usage.mock.calls.length, 1);
  }).pipe(Effect.provide(FooterRenderService.layer(port)));
});

it.effect("the port is live: a changed getter changes the next render", () => {
  // Arrange: a mutable cwd behind one getter.
  let cwd = "/first/cwd";
  const port = stubPort({ cwd: () => cwd });

  return Effect.gen(function* () {
    const svc = yield* FooterRenderService;

    // Act: render, mutate, render again.
    const first = yield* svc.render(80);
    cwd = "/second/cwd";
    const second = yield* svc.render(80);

    // Assert: nothing was captured at build time.
    assert.ok(EffectString.includes(first[0]!, "/first/cwd"));
    assert.ok(EffectString.includes(second[0]!, "/second/cwd"));
  }).pipe(Effect.provide(FooterRenderService.layer(port)));
});

it("the plain provider resolves every fact from the pi context", () => {
  // Arrange: a footer context double with known values.
  const entries = [
    {
      type: "message",
      id: "a1",
      parentId: null,
      timestamp: "t1",
      message: {
        role: "assistant",
        content: [],
        usage: {
          input: 1200,
          output: 400,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 1600,
          cost: { input: 0.02, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.03 },
        },
      },
    },
  ];
  const sessionManager = {
    getCwd: () => "/provider/cwd",
    getEntries: () => entries,
  };
  const ctx = footerCtxDouble({
    model: { provider: "anthropic", id: "claude", contextWindow: 200000 },
    cwd: "/provider/cwd",
    getContextUsage: () => ({ contextWindow: 200000, tokens: 100000, percent: 50 }),
    sessionManager,
    ui: { theme: plainTheme },
  });
  const config: TuiConfig = { ...DEFAULT_CONFIG };
  const tracker = new ActivityTracker();
  const statuses = new Map([["lint", "running"]]);
  const port = makePlainChromeProvider(ctx, {
    state: () => ({
      git: GitStatus.empty(),
      runtime: [],
      sessionStartEpoch: 0,
      lastDoneIn: 42,
      tracker,
    }),
    config: () => config,
    model: () => ({ provider: "Anthropic", model: "claude", effort: "medium" }),
    extensionStatuses: () => statuses,
  });

  // Act/Assert: every fact comes from the double, through its getter.
  assert.strictEqual(port.facts.cwd(), "/provider/cwd");
  assert.strictEqual(port.facts.model().model, "claude");
  assert.strictEqual(port.facts.usage().input, 1200);
  assert.strictEqual(port.facts.contextUsage()?.percent, 50);
  assert.strictEqual(port.facts.config(), config);
  assert.strictEqual(port.facts.theme(), plainTheme);
  assert.strictEqual(port.facts.activity(), tracker);
  assert.strictEqual(port.facts.lastDoneIn(), 42);
  assert.strictEqual(port.facts.extensionStatuses(), statuses);

  // Liveness: a mutated double is reflected on the next read, not snapshotted.
  sessionManager.getCwd = () => "/mutated/cwd";
  assert.strictEqual(port.facts.cwd(), "/mutated/cwd");
});

it("the mount builds exactly one provider and hands it everywhere", () => {
  // Arrange: the mount wiring's own source text (no test imports index.ts).
  const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");

  // Assert: one builder construction (D3/D11), and the plain selection gone.
  assert.strictEqual(
    Option.match(EffectString.match(source, /makeChromePortBuilder\(/g), {
      onNone: () => 0,
      onSome: (matches) => matches.length,
    }),
    1,
  );
  assert.strictEqual(
    Option.match(EffectString.match(source, /makePlainChromeProvider\(/g), {
      onNone: () => 0,
      onSome: (matches) => matches.length,
    }),
    0,
  );
  assert.strictEqual(
    Option.match(EffectString.match(source, /buildChromePort\(/g), {
      onNone: () => 0,
      onSome: (matches) => matches.length,
    }),
    0,
  );
  assert.ok(EffectString.includes(source, "installHeader(ctx, port)"));
  assert.ok(EffectString.includes(source, "installFooter(ctx, port,"));
  assert.ok(EffectString.includes(source, "resolveGlyphs(port.facts.config().icons.mode)"));
});
