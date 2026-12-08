// Each test is its own entry point: it builds a fresh layer for one scenario and
// runs its effects inside it, so providing there is the pattern the rule allows.
/* oxlint-disable effecttsgo/strict-effect-provide */
import { afterEach, assert, beforeEach, it, vi } from "@effect/vitest";
import { themeDouble } from "@ftrdotdev/pi-test-kit";
import { footerCtxDouble, stubChromePort } from "../../test-support/doubles.ts";
import { Array as EffectArray, Effect, String as EffectString, Option } from "effect";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { GitStatus } from "../commands/git-status.ts";
import type { TuiConfig } from "../config.ts";
import type { IconGlyphs } from "../icons.ts";
import { ActivityTracker, type ActivityEvent } from "../activity.ts";
import type { FooterState } from "../state.ts";
import { getUsageTotals, invalidateUsageCache } from "../state.ts";
import {
  FooterRenderService,
  installFooter,
  planFooterLine1,
  planFooterLine2,
  type FooterHooks,
} from "./footer.ts";
import { composeLine } from "../chrome/budget.ts";
import { makePlainChromeProvider, type ChromeFacts, type ChromePort } from "../chrome/port.ts";
import { renderTimerSegment } from "./render-helpers.ts";

// ---------------------------------------------------------------------------
// Deterministic fixture — the footer's current pixels are frozen here BEFORE
// its pipeline is rewritten (Slice 3), so the refactor can be proven
// byte-identical. Determinism requirements:
//  - icon mode pinned to "ascii" (env-free glyphs, icons.ts:119-123)
//  - no active timer and no runtime (no wall-clock or subprocess dependence)
//  - fixed session entries under a constant cache key (state.ts:24-30)
//  - cwd outside any plausible HOME so formatCwd renders the literal path
//  - the same identity theme instance passed as both the factory theme
//    argument and ctx.ui.theme (the recorded identity assumption)
// ---------------------------------------------------------------------------

const plainTheme = themeDouble({ bold: (text) => `*${text}*` });

const WIDTHS = [30, 40, 60, 80, 100, 120];

/** The instant a test that consults the clock installs before it renders. */
const FIXED_CLOCK = Date.parse("2021-03-04T05:06:07.000Z");

// Timers are the runner's job: the fragment carries no clock policy, so this
// file puts the real clock back after any test that faked it.
afterEach(() => vi.useRealTimers());

// The usage cache is a single module slot, so every test starts empty.
beforeEach(() => invalidateUsageCache());

const state: FooterState = {
  git: GitStatus.make({
    branch: "feature/refactor",
    ahead: 2,
    behind: 1,
    modified: 3,
    untracked: 1,
    staged: 2,
    stashed: 1,
    conflicted: 0,
    renamed: 0,
    deleted: 0,
    commit: null,
  }),
  runtime: [],
  sessionStartEpoch: 1_700_000_000_000,
  lastDoneIn: undefined,
  tracker: new ActivityTracker(),
};

const getState = () => state;

const config: TuiConfig = {
  enabled: true,
  settingsLanguage: "en",
  vim: false,
  icons: { mode: "ascii" },
  footerSegments: {
    cwd: true,
    gitBranch: true,
    gitStatus: true,
    gitCommit: true,
    runtime: true,
    context: true,
    tokens: true,
    cost: true,
    extensionStatuses: true,
  },
  telemetry: {
    enabled: true,
    tps: true,
    ttft: true,
    duration: true,
    tokens: true,
    stalls: true,
    cost: true,
  },
  smartCompaction: {
    enabled: true,
    classifier: null,
    needsContextProbabilityThreshold: 0.5,
    minAnswerConfidence: 0.5,
    maxCandidates: 8,
    minContextTokens: 100_000,
    minContextFraction: 0.2,
    nudgeContextTokens: 450_000,
    nudgeContextFraction: 0.7,
  },
};
const getConfig = () => config;

const getModelMeta = () => ({
  provider: "Anthropic",
  model: "claude-sonnet-4-0",
  effort: "medium",
});

// One user message and two assistant messages with fixed usage values; the
// list (and therefore the module usage-cache key) never changes.
const ENTRIES = [
  {
    type: "message",
    id: "u1",
    parentId: null,
    timestamp: "t0",
    message: { role: "user", content: "hi" },
  },
  {
    type: "message",
    id: "a1",
    parentId: "u1",
    timestamp: "t1",
    message: {
      role: "assistant",
      content: [],
      usage: {
        input: 1200,
        output: 400,
        cacheRead: 800,
        cacheWrite: 100,
        totalTokens: 2500,
        cost: { input: 0.02, output: 0.01, cacheRead: 0.01, cacheWrite: 0.002, total: 0.042 },
      },
      timestamp: 1_700_000_001_000,
    },
  },
  {
    type: "message",
    id: "a2",
    parentId: "a1",
    timestamp: "t2",
    message: {
      role: "assistant",
      content: [],
      usage: {
        input: 1200,
        output: 400,
        cacheRead: 800,
        cacheWrite: 100,
        totalTokens: 2500,
        cost: { input: 0.02, output: 0.01, cacheRead: 0.01, cacheWrite: 0.002, total: 0.042 },
      },
      timestamp: 1_700_000_002_000,
    },
  },
];

const ctxFixture = {
  model: { provider: "anthropic", id: "claude-sonnet-4-0", contextWindow: 200000, reasoning: true },
  cwd: "/workspace/pi-mono",
  getContextUsage: () => ({ contextWindow: 200000, tokens: 100000, percent: 50.0 }),
  sessionManager: {
    getCwd: () => "/workspace/pi-mono",
    getEntries: () => ENTRIES,
  },
  theme: plainTheme,
};

// Fake ctx.ui.setFooter captures the factory; the SAME identity theme
// instance is passed as both the factory theme argument and ctx.ui.theme
// (the recorded identity assumption).
const makeMountCtx = (captureFactory: (f: unknown) => void) =>
  footerCtxDouble({
    model: ctxFixture.model,
    cwd: ctxFixture.cwd,
    getContextUsage: ctxFixture.getContextUsage,
    sessionManager: ctxFixture.sessionManager,
    ui: {
      theme: plainTheme,
      setFooter(factory: unknown) {
        captureFactory(factory);
      },
    },
  });

const runMount = (): { component: { render(width: number): string[] } } => {
  let capturedFactory: ((tui: unknown, theme: Theme, data: unknown) => unknown) | undefined;
  const mountCtx = makeMountCtx((factory) => {
    capturedFactory = factory as typeof capturedFactory;
  });
  const hooks: FooterHooks = {
    setRequestRender: () => {},
    scheduleGitRefresh: () => {},
  };
  installFooter(
    mountCtx,
    makePlainChromeProvider(mountCtx, {
      state: getState,
      config: getConfig,
      model: getModelMeta,
      extensionStatuses: () => new Map(),
    }),
    hooks,
  );
  const component = capturedFactory!(undefined, plainTheme, footerData()) as {
    render(width: number): string[];
  };
  return { component };
};

const footerData = () => ({
  getGitBranch: () => null,
  getExtensionStatuses: () =>
    new Map([
      ["lint", "running"],
      ["build", "2 errors"],
    ]),
  getAvailableProviderCount: () => 0,
  onBranchChange: () => () => {},
});

const FOOTER_EXPECTED: Record<string, string[]> = {
  30: [
    "                   ◧ 100k/200k",
    "◈ Anthropic · claude-sonnet\u001b[0m...\u001b[0m",
    "❖ 2 errors | running",
  ],
  40: [
    "⌂ /.../pi-mono ⎇ feature/\u001b[0m...\u001b[0m ◧ 100k/200k",
    "◈ Anthropic · claude-sonnet-4-0 ↑ 2.4\u001b[0m...\u001b[0m",
    "❖ 2 errors | running",
  ],
  60: [
    "⌂ /workspace/pi-mono ⎇ feature/refactor [●3 ▲\u001b[0m...\u001b[0m ◧ 100k/200k",
    "◈ Anthropic · claude-sonnet-4-0     ↑ 2.4k | ↓ 800 | $ 0.084",
    "❖ 2 errors | running",
  ],
  80: [
    "⌂ /workspace/pi-mono ⎇ feature/refactor [●3 ▲2 ?1 ▣1 ⋔2/1]           ◧ 100k/200k",
    "◈ Anthropic · claude-sonnet-4-0 · ✳ medium              ↑ 2.4k | ↓ 800 | $ 0.084",
    "❖ 2 errors | running",
  ],
  100: [
    "⌂ /workspace/pi-mono ⎇ feature/refactor [●3 ▲2 ?1 ▣1 ⋔2/1]                               ◧ 100k/200k",
    "◈ Anthropic · claude-sonnet-4-0 · ✳ medium                                  ↑ 2.4k | ↓ 800 | $ 0.084",
    "❖ 2 errors | running",
  ],
  120: [
    "⌂ /workspace/pi-mono ⎇ feature/refactor [●3 ▲2 ?1 ▣1 ⋔2/1]                                                   ◧ 100k/200k",
    "◈ Anthropic · claude-sonnet-4-0 · ✳ medium                                                      ↑ 2.4k | ↓ 800 | $ 0.084",
    "❖ 2 errors | running",
  ],
};

it("the footer renders identical lines across repeated runs under the deterministic fixture", () => {
  const { component } = runMount();
  const first = EffectArray.map(WIDTHS, (w) => component.render(w));
  const mirror = EffectArray.map(WIDTHS, (w) => component.render(w));
  assert.deepStrictEqual(mirror, first);
});

it("regresses the current footer output byte-for-byte at every fixed width", () => {
  const { component } = runMount();
  for (const w of WIDTHS) {
    assert.deepStrictEqual(component.render(w), FOOTER_EXPECTED[String(w)]);
    assert.deepStrictEqual(component.render(w), FOOTER_EXPECTED[String(w)]);
  }
});

it("installFooter registers the request-render hook and branch subscriber at mount and clears both on dispose", () => {
  let capturedFactory: ((tui: unknown, theme: Theme, data: unknown) => unknown) | undefined;
  const mountCtx = makeMountCtx((factory) => {
    capturedFactory = factory as typeof capturedFactory;
  });

  let renders = 0;
  let refreshCalls = 0;
  const requestRenderFns: ((() => void) | undefined)[] = [];
  const hooks: FooterHooks = {
    setRequestRender: (fn) => {
      requestRenderFns.push(fn);
    },
    scheduleGitRefresh: () => {
      refreshCalls += 1;
    },
  };
  const branchCbs: (() => void)[] = [];
  let unsubCalls = 0;
  const data = {
    getExtensionStatuses: () => new Map(),
    onBranchChange(cb: () => void) {
      branchCbs.push(cb);
      return () => {
        unsubCalls += 1;
      };
    },
  };

  installFooter(
    mountCtx,
    makePlainChromeProvider(mountCtx, {
      state: getState,
      config: getConfig,
      model: getModelMeta,
      extensionStatuses: () => new Map(),
    }),
    hooks,
  );
  const tui = {
    requestRender: () => {
      renders++;
    },
  };
  const component = capturedFactory!(tui, plainTheme, data) as { dispose: () => void };

  // Mount side effects (footer.ts:196-200): one recorded request-render
  // function and exactly one branch-change subscription.
  assert.strictEqual(requestRenderFns.length, 1);
  assert.strictEqual(typeof requestRenderFns[0], "function");
  assert.strictEqual(branchCbs.length, 1);

  // The request-render hook drives the tui re-render.
  requestRenderFns[0]!();
  assert.strictEqual(renders, 1);

  // A branch change triggers a git refresh and a tui re-render (footer.ts:197-200).
  branchCbs[0]!();
  assert.strictEqual(refreshCalls, 1);
  assert.strictEqual(renders, 2);

  // dispose clears the branch subscription and the hook (footer.ts:203-207).
  component.dispose();
  assert.strictEqual(unsubCalls, 1);
  assert.deepStrictEqual(requestRenderFns.slice(1), [undefined]);
});
// ---------------------------------------------------------------------------
// FooterRenderService — direct service-level tests (Slice 3)
// ---------------------------------------------------------------------------

// The context the service reads: same fixture, no setFooter seam involved.
const svcCtx = footerCtxDouble({
  model: ctxFixture.model,
  cwd: ctxFixture.cwd,
  getContextUsage: ctxFixture.getContextUsage,
  sessionManager: ctxFixture.sessionManager,
  ui: { theme: plainTheme },
});

const footerLayer = (getConfigOverride: () => TuiConfig = getConfig) =>
  FooterRenderService.layer(portFor({ config: getConfigOverride }));

/** The plain provider over the service fixture context. */
const portFor = (
  overrides: { state?: () => FooterState; config?: () => TuiConfig } = {},
): ChromePort =>
  makePlainChromeProvider(svcCtx, {
    state: overrides.state ?? getState,
    config: overrides.config ?? getConfig,
    model: getModelMeta,
    extensionStatuses: () => footerData().getExtensionStatuses(),
  });

/** The service fixture port with an explicit theme (for styling assertions). */
const themedPort = (theme: Theme): ChromePort => {
  const port = portFor();
  return { facts: { ...port.facts, theme: () => theme } };
};

/** Config with only the token total and cost facts on. */
const onlyTokensAndCostConfig: TuiConfig = {
  ...config,
  footerSegments: {
    cwd: false,
    gitBranch: false,
    gitStatus: false,
    gitCommit: false,
    runtime: false,
    context: false,
    tokens: true,
    cost: true,
    extensionStatuses: false,
  },
};

/** A `ChromePort` for the pure planners, with the token/cost fixture default. */
const stubPort = (overrides: Partial<ChromeFacts> = {}): ChromePort =>
  stubChromePort({
    config: () => onlyTokensAndCostConfig,
    usage: () => ({
      input: 1200,
      output: 400,
      cacheRead: 800,
      cacheWrite: 100,
      cost: 0.084,
      latestCacheHitRate: 38.1,
    }),
    ...overrides,
  });

it.effect("the footer never renders work-state words", () => {
  // Arrange: a live run with two seconds elapsed on a frozen clock.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(FIXED_CLOCK);
  const tracker = new ActivityTracker();
  tracker.handle({ type: "run_start", now: FIXED_CLOCK - 2000 });
  const liveState = timerState({ tracker, lastDoneIn: undefined });

  return Effect.gen(function* () {
    const svc = yield* FooterRenderService;

    // Act: read line 1.
    const line1 = (yield* svc.render(80))[0]!;

    // Assert: work state is pi's editor indicator, not a footer word.
    assert.ok(!EffectString.includes(line1, "working"));
    assert.ok(!EffectString.includes(line1, "waiting"));
    assert.ok(!EffectString.includes(line1, "done"));
    assert.ok(EffectString.includes(line1, "2s"));
  }).pipe(Effect.provide(FooterRenderService.layer(portFor({ state: () => liveState }))));
});

it("the footer drops the cache-hit chip and keeps token totals and cost", () => {
  // Arrange: the fixture's cache tokens are non-zero.
  const { component } = runMount();

  // Act: read line 2.
  const line2 = component.render(80)[1]!;

  // Assert: token totals and cost remain; no `c 38.1%` chip.
  assert.match(line2, /\| \$\s?0\.084$/);
  assert.ok(!/\bc\s?\d/.test(line2));
});

it("line 2 is fitted by declared priority, not by a tail truncation", () => {
  // Arrange: only the token total and cost facts resolve; the model identity
  // is below its declared floor and is unavailable.
  // Act: plan line 2 at 20 columns.
  const decisions = planFooterLine2(stubPort(), 20);

  // Assert: the token total (priority 8) survives, cost (7) yields in order.
  const token = Option.getOrUndefined(
    EffectArray.findFirst(decisions, (entry) => entry.id === "tokenCounts"),
  );
  const cost = Option.getOrUndefined(
    EffectArray.findFirst(decisions, (entry) => entry.id === "cost"),
  );
  assert.ok(token);
  assert.ok(cost);
  assert.ok(token.action === "keep" || token.action === "truncate");
  assert.strictEqual(cost.action, "drop");
  assert.ok(composeLine(decisions, 20).length <= 20);
});

it("keeps the context ratio at 30 columns before any tokens are counted", () => {
  // Arrange: the window is known, but the session has no estimated tokens yet.
  const base = portFor();
  for (const tokens of [0, null]) {
    const port: ChromePort = {
      facts: {
        ...base.facts,
        contextUsage: () => ({ tokens, contextWindow: 200_000, percent: tokens }),
      },
    };

    // Act: plan line 1 at the narrow width.
    const context = Option.getOrUndefined(
      EffectArray.findFirst(planFooterLine1(port, 30), (entry) => entry.id === "contextOccupancy"),
    );

    // Assert: the highest-priority fact is kept, not dropped by its floor.
    assert.ok(context, `${tokens}: missing context decision`);
    assert.notStrictEqual(context.action, "drop", `${tokens}: context dropped`);
    assert.ok(
      EffectString.includes(composeLine([context], 30), tokens === null ? "—/200k" : "0/200k"),
    );
  }
});

it("keeps every non-off thinking level, including low and max", () => {
  const base = portFor();
  for (const effort of ["minimal", "low", "medium", "high", "xhigh", "max"]) {
    // Arrange: the same footer, with the model reporting this effort.
    const port: ChromePort = {
      facts: {
        ...base.facts,
        model: () => ({ provider: "Anthropic", model: "claude-sonnet-4-0", effort }),
      },
    };

    // Act: plan line 2 at the frozen 80-column width.
    const thinking = Option.getOrUndefined(
      EffectArray.findFirst(planFooterLine2(port, 80), (entry) => entry.id === "thinking"),
    );

    // Assert: the label is present, not dropped below its floor.
    assert.ok(thinking, `${effort}: missing thinking decision`);
    assert.notStrictEqual(thinking.action, "drop", `${effort}: dropped`);
    assert.ok(EffectString.includes(thinking.text, effort), `${effort}: missing label`);
  }
});

it.effect("styles the line-2 separators with the theme's dim token", () => {
  // Arrange: a theme that records dim paint without changing visible width.
  const dims: string[] = [];
  const spyTheme = themeDouble({
    fg: (color, text) => {
      if (color === "dim") dims.push(text);
      return text;
    },
  });

  return Effect.gen(function* () {
    const svc = yield* FooterRenderService;

    // Act: render through the service, not the composer directly.
    const line = (yield* svc.render(80))[1]!;

    // Assert: the stats pipe and both dots (model identity and the thinking
    // separator) are painted dim by the service wiring.
    assert.ok(EffectString.includes(line, "↑"));
    assert.ok(dims.includes(" | "));
    assert.ok(EffectArray.filter(dims, (text) => text === " · ").length >= 2);
  }).pipe(Effect.provide(FooterRenderService.layer(themedPort(spyTheme))));
});

it.effect(
  "FooterRenderService.render reproduces the frozen golden lines at every pinned width",
  () =>
    Effect.gen(function* () {
      const svc = yield* FooterRenderService;
      for (const w of WIDTHS) {
        const rendered = yield* svc.render(w);
        assert.deepStrictEqual(rendered, FOOTER_EXPECTED[String(w)]);
      }
    }).pipe(Effect.provide(footerLayer())),
);

it.effect("FooterRenderService.render returns a single empty line for non-positive widths", () =>
  Effect.gen(function* () {
    const svc = yield* FooterRenderService;
    const zero = yield* svc.render(0);
    assert.deepStrictEqual(zero, [""]);
    const negative = yield* svc.render(-1);
    assert.deepStrictEqual(negative, [""]);
  }).pipe(Effect.provide(footerLayer())),
);

it.effect("FooterRenderService.render re-invokes the live getters on every run", () => {
  let liveConfig: TuiConfig = config;
  return Effect.gen(function* () {
    const svc = yield* FooterRenderService;

    const withContext = yield* svc.render(80);
    assert.ok(EffectString.includes(withContext[0]!, "100k/200k"));

    liveConfig = {
      ...config,
      footerSegments: { ...config.footerSegments, context: false },
    };
    const withoutContext = yield* svc.render(80);
    assert.ok(!EffectString.includes(withoutContext[0]!, "100k/200k"));
    assert.ok(EffectString.includes(withoutContext[0]!, "feature/refactor"));
  }).pipe(Effect.provide(footerLayer(() => liveConfig)));
});

// ---------------------------------------------------------------------------
// Wait-aware timer segment (ui_prompt_* refinement, pi 0.84.4+) — the `now`
// argument keeps these deterministic; the golden fixtures above still freeze
// the no-timer pixels byte-for-byte.
// ---------------------------------------------------------------------------

const timerTheme = themeDouble({
  fg: (color, text) => `${color}:${text}`,
  bold: (text) => `*${text}*`,
});

const TIMER_GLYPHS = { working: "o", done: "+", inference: "~", tool: ">" } as IconGlyphs;

const timerState = (overrides: Partial<FooterState> = {}): FooterState => ({
  ...state,
  ...overrides,
});

/** A FooterState whose tracker has consumed a scripted event sequence. */
const scriptedState = (
  events: ActivityEvent[],
  overrides: Partial<FooterState> = {},
): FooterState => {
  const tracker = new ActivityTracker();
  for (const event of events) tracker.handle(event);
  return timerState({ tracker, ...overrides });
};

const timerSegment = (s: FooterState, now: number) =>
  renderTimerSegment(timerTheme, s.tracker, s.lastDoneIn, TIMER_GLYPHS, now);

it("renderTimerSegment renders nothing without an active or finished timer", () => {
  assert.strictEqual(timerSegment(timerState(), 5000), undefined);
});

it("renderTimerSegment counts working time excluding completed user waits", () => {
  const s = scriptedState([
    { type: "run_start", now: 1000 },
    { type: "wait_start", now: 2000 },
    { type: "wait_end", now: 4000 },
  ]);
  // Elapsed 4s minus a completed 2s wait = 2s of active work; no inference
  // or tool spans in this script, so there is no split.
  const seg = timerSegment(s, 5000);
  assert.strictEqual(seg?.total, "accent:o accent:2s");
  assert.strictEqual(seg?.split, "");
});

it("renderTimerSegment reports waiting while a user prompt is open", () => {
  const s = scriptedState([
    { type: "run_start", now: 1000 },
    { type: "wait_start", now: 2000 },
    { type: "wait_end", now: 4000 },
    { type: "wait_start", now: 4000 },
  ]);
  // The open wait spans 1s (t=4s..5s); working time stops counting and the
  // label is exactly the previous waiting string.
  const seg = timerSegment(s, 5000);
  assert.strictEqual(seg?.total, "warning:o warning:1s");
  assert.strictEqual(seg?.split, "");
});

it("renderTimerSegment reports the finished run's wait-free duration", () => {
  const s = timerState({ lastDoneIn: 90_000 });
  const seg = timerSegment(s, 5000);
  assert.strictEqual(seg?.total, "success:+ text:1m 30s");
  // A tracker that never ran has no frozen split.
  assert.strictEqual(seg?.split, "");
});

it("renderTimerSegment shows the live total and split while working", () => {
  const s = scriptedState([
    { type: "run_start", now: 1000 },
    { type: "message_start", role: "assistant", now: 1000 },
    { type: "tool_start", callId: "a", now: 2000 },
    { type: "tool_end", callId: "a", now: 4000 },
    { type: "message_end", role: "assistant", now: 5000 },
  ]);
  // At t=6s: inference 1000..2000 + 4000..5000 = 2s (tool subsumes the
  // open message while it runs); tool 2000..4000 = 2s; total 1000..6000.
  const seg = timerSegment(s, 6000);
  assert.strictEqual(seg?.total, "accent:o accent:5s");
  assert.strictEqual(seg?.split, "dim:~ accent:2s dim:> accent:2s");
});

it("renderTimerSegment shows the frozen total and split after the run", () => {
  const tracker = new ActivityTracker();
  for (const event of [
    { type: "run_start", now: 1000 },
    { type: "message_start", role: "assistant", now: 1000 },
    { type: "tool_start", callId: "a", now: 2000 },
    { type: "tool_end", callId: "a", now: 4000 },
    { type: "message_end", role: "assistant", now: 5000 },
  ] as ActivityEvent[]) {
    tracker.handle(event);
  }
  // The wiring stores lastDoneIn = frozen total - frozen wait.
  const frozen = tracker.closeRun(6000);
  const s = timerState({ tracker, lastDoneIn: frozen.total - frozen.wait });

  // Frozen: the same pixels at any later instant — no live ticking.
  const at = (now: number) => timerSegment(s, now);
  for (const now of [7000, 60_000]) {
    const seg = at(now);
    assert.strictEqual(seg?.total, "success:+ text:5s");
    assert.strictEqual(seg?.split, "dim:~ accent:2s dim:> accent:2s");
  }
});

it.effect("the split yields before the total on narrow widths", () => {
  // A live run whose buckets are non-zero: a complete 10s run ending in the
  // past, so the render's clock never moves between the events and the read.
  vi.useFakeTimers({ toFake: ["Date"] });
  const base = FIXED_CLOCK;
  vi.setSystemTime(base);
  const tracker = new ActivityTracker();
  for (const event of [
    { type: "run_start", now: base - 10_000 },
    { type: "message_start", role: "assistant", now: base - 10_000 },
    { type: "tool_start", callId: "a", now: base - 9000 },
    { type: "tool_end", callId: "a", now: base - 7000 },
    { type: "message_end", role: "assistant", now: base - 6000 },
  ] as ActivityEvent[]) {
    tracker.handle(event);
  }
  const liveState = timerState({ tracker });

  // Line 1 carries only the timer: every other segment is disabled.
  const bareConfig: TuiConfig = {
    ...config,
    footerSegments: {
      ...config.footerSegments,
      cwd: false,
      gitBranch: false,
      gitStatus: false,
      gitCommit: false,
      runtime: false,
      context: false,
    },
  };
  return Effect.gen(function* () {
    const packSvc = yield* FooterRenderService;

    const narrow = (yield* packSvc.render(10))[0]!;
    const wide = (yield* packSvc.render(40))[0]!;

    // Narrow: the split (priority 6) drops, the total (priority 12) survives.
    assert.ok(EffectString.includes(narrow, "▶"));
    assert.ok(!EffectString.includes(narrow, "✻"));
    assert.ok(!EffectString.includes(narrow, "⚙"));
    // Wide: both parts render.
    assert.ok(EffectString.includes(wide, "▶"));
    assert.ok(EffectString.includes(wide, "✻"));
    assert.ok(EffectString.includes(wide, "⚙"));
    // The renderer must read the faked system Date and leave it alone; the
    // `Clock` service would read the real time this test never fakes.
    // oxlint-disable-next-line effecttsgo/global-date-in-effect -- the test fakes `Date` and asserts the render leaves it alone
    assert.strictEqual(Date.now(), base);
  }).pipe(
    Effect.provide(
      FooterRenderService.layer(portFor({ state: () => liveState, config: () => bareConfig })),
    ),
  );
});

// ---------------------------------------------------------------------------
// Module state — the usage cache is one slot the file must not inherit
// ---------------------------------------------------------------------------

it("invalidating the usage cache makes the next read recompute", () => {
  // The cache is keyed by the session entries; the first read fills it and the
  // invalidator is the only thing that empties it. Without this hook the suite
  // would depend on ENTRIES never changing across files.
  const first = getUsageTotals(svcCtx);
  assert.strictEqual(getUsageTotals(svcCtx), first);

  invalidateUsageCache();

  const recomputed = getUsageTotals(svcCtx);
  assert.notStrictEqual(recomputed, first);
  assert.deepStrictEqual(recomputed, first);
});

let filledTotals: unknown;

it("a usage read caches its totals", () => {
  const totals = getUsageTotals(svcCtx);
  filledTotals = totals;
  assert.strictEqual(getUsageTotals(svcCtx), totals);
});

it("a test starts with an empty usage cache", () => {
  // Order-independent: if the caching test ran first, the hook above emptied
  // the cache, so this read is a new object; otherwise nothing was cached yet
  // and the comparison is against `undefined`. Without the hook the second
  // order returns the previous test's object and this fails.
  assert.notStrictEqual(getUsageTotals(svcCtx), filledTotals);
});
