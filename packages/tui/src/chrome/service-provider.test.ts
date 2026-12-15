// Each test is its own entry point: it builds a fresh layer for one scenario and
// runs its effects inside it, so providing there is the pattern the rule allows.
/* oxlint-disable effecttsgo/strict-effect-provide */
import { afterEach, assert, beforeEach, it, vi } from "@effect/vitest";
import { themeDouble } from "@ftrdotdev/pi-test-kit";
import { Effect } from "effect";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { footerCtxDouble } from "../../test-support/doubles.ts";
import { ActivityService, ActivityServiceTestLayer } from "../activity.ts";
import { GitStatus } from "../commands/git-status.ts";
import { DEFAULT_CONFIG, type TuiConfig } from "../config.ts";
import { createTuiSessionHost, type TuiSessionHost } from "../layers.ts";
import type { RuntimeEnv } from "../runtime.ts";
import { RuntimeInfoService, RuntimeInfoServiceTestLayer } from "../runtime-service.ts";
import { invalidateUsageCache, type ModelMeta, type SessionEntry } from "../state.ts";
import { TurnTelemetryService, TurnTelemetryServiceTestLayer } from "../telemetry.ts";
import { UsageTotalsService, UsageTotalsServiceTestLayer } from "../usage-totals-service.ts";
import { FooterRenderService, FooterRenderServiceLayer } from "../ui/footer.ts";
import { HeaderRenderService, HeaderRenderServiceLayer } from "../ui/header.ts";
import { composeNotifyLine } from "../telemetry.ts";
import { makeChromePortBuilder } from "./service-provider.ts";
import { makePlainChromeProvider } from "./port.ts";

// ---------------------------------------------------------------------------
// A/B parity: the service provider must produce the same facts, frames and
// notify lines as plan 1's plain provider. The plain pipeline stays the
// oracle, so the frozen tables anchor both (D12: freeze the clock).
// ---------------------------------------------------------------------------

const plainTheme = themeDouble();

const WIDTHS = [30, 40, 60, 80, 100, 120] as const;

const config: TuiConfig = { ...DEFAULT_CONFIG, icons: { mode: "ascii" } };

const MODEL: ModelMeta = {
  provider: "Anthropic",
  model: "claude-sonnet-4-0",
  effort: "medium",
};

const STATUSES = new Map([["lint", "running"]]);

const GIT = GitStatus.make({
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
});

/** One user message and two assistant messages with fixed usage values. */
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

interface Fixture {
  readonly ctx: ExtensionContext;
  readonly host: TuiSessionHost;
  readonly entries: unknown[];
}

const makeFixture = (): Fixture => {
  const entries: unknown[] = [...ENTRIES];
  const ctx = footerCtxDouble({
    model: {
      provider: "anthropic",
      id: "claude-sonnet-4-0",
      contextWindow: 200000,
      reasoning: true,
    },
    cwd: "/workspace/pi-mono",
    getContextUsage: () => ({ contextWindow: 200000, tokens: 100000, percent: 50.0 }),
    sessionManager: {
      getCwd: () => "/workspace/pi-mono",
      getEntries: () => entries,
    },
    ui: { theme: plainTheme },
  });
  const host = createTuiSessionHost();
  host.state.git = GIT;
  host.state.sessionStartEpoch = 1_700_000_000_000;
  return { ctx, host, entries };
};

const emptyEnv: RuntimeEnv = {
  matches: () => Effect.succeed(false),
  fingerprint: () => Effect.succeed(""),
  version: () => Effect.undefined,
};

const sources = {
  config: () => config,
  model: () => MODEL,
  extensionStatuses: () => STATUSES,
};

/** Resolves the three handles once, then builds both providers over one fixture. */
const providersOver = Effect.fnUntraced(function* (fixture: Fixture) {
  const activity = yield* Effect.service(ActivityService).pipe(
    Effect.provide(ActivityServiceTestLayer(() => fixture.host.state)),
  );
  const usage = yield* Effect.service(UsageTotalsService).pipe(
    Effect.provide(
      UsageTotalsServiceTestLayer(
        () => fixture.entries as SessionEntry[],
        () => 1,
      ),
    ),
  );
  const runtime = yield* Effect.service(RuntimeInfoService).pipe(
    Effect.provide(
      RuntimeInfoServiceTestLayer(
        emptyEnv,
        () => fixture.host.state,
        () => 1,
      ),
    ),
  );
  const handles = { activity, usage, runtime };
  const plain = makePlainChromeProvider(fixture.ctx, {
    state: () => fixture.host.state,
    ...sources,
  });
  const service = makeChromePortBuilder(fixture.host, handles)(fixture.ctx, sources);
  return { plain, service };
});

// Fake only Date: the footer timer reads `port.facts.now()`, so two renders a
// moment apart could straddle a second boundary (D12).
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(0);
  invalidateUsageCache();
});

afterEach(() => vi.useRealTimers());

it.effect("the provider satisfies every port member and is live", () =>
  Effect.gen(function* () {
    // Arrange
    const fixture = makeFixture();
    const { plain, service } = yield* providersOver(fixture);
    const reads: ReadonlyArray<readonly [string, () => unknown, () => unknown]> = [
      ["cwd", () => plain.facts.cwd(), () => service.facts.cwd()],
      ["git", () => plain.facts.git(), () => service.facts.git()],
      ["runtime", () => plain.facts.runtime(), () => service.facts.runtime()],
      ["usage", () => plain.facts.usage(), () => service.facts.usage()],
      ["model", () => plain.facts.model(), () => service.facts.model()],
      ["contextUsage", () => plain.facts.contextUsage(), () => service.facts.contextUsage()],
      [
        "extensionStatuses",
        () => plain.facts.extensionStatuses(),
        () => service.facts.extensionStatuses(),
      ],
      ["activity", () => plain.facts.activity(), () => service.facts.activity()],
      ["lastDoneIn", () => plain.facts.lastDoneIn(), () => service.facts.lastDoneIn()],
      ["config", () => plain.facts.config(), () => service.facts.config()],
      ["theme", () => plain.facts.theme(), () => service.facts.theme()],
      ["now", () => plain.facts.now(), () => service.facts.now()],
      ["notifyWidth", () => plain.facts.notifyWidth(), () => service.facts.notifyWidth()],
    ];

    // Act/Assert: every member agrees.
    for (const [name, plainRead, serviceRead] of reads) {
      assert.deepStrictEqual(serviceRead(), plainRead(), `${name} differs`);
    }

    // Act: mutate the host state and the entries behind both providers.
    fixture.host.state.git = GitStatus.make({
      branch: "next",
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
    });
    fixture.entries.push({
      type: "message",
      id: "a3",
      parentId: "a2",
      timestamp: "t3",
      message: {
        role: "assistant",
        content: [],
        usage: {
          input: 10,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 10,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 },
        },
        timestamp: 1_700_000_003_000,
      },
    });

    // Assert: both see the new values; nothing was snapshotted at build.
    assert.strictEqual(service.facts.git(), plain.facts.git());
    assert.strictEqual(service.facts.git().branch, "next");
    assert.strictEqual(service.facts.usage().input, plain.facts.usage().input);
    assert.strictEqual(service.facts.usage().input, 2410);
  }),
);

it.effect("footer frames are byte-identical through both providers at every pinned width", () =>
  Effect.gen(function* () {
    // Arrange
    const fixture = makeFixture();
    const { plain, service } = yield* providersOver(fixture);
    const renderOver = (port: typeof plain) =>
      Effect.gen(function* () {
        const renderer = yield* FooterRenderService;
        const lines: (readonly string[])[] = [];
        for (const width of WIDTHS) {
          const line = yield* renderer.render(width);
          lines.push(line);
        }
        return lines;
      }).pipe(Effect.provide(FooterRenderServiceLayer(port)));

    // Act
    const plainFrames = yield* renderOver(plain);
    const serviceFrames = yield* renderOver(service);

    // Assert: byte-identical per width, same line count (statuses included).
    for (let index = 0; index < WIDTHS.length; index++) {
      assert.deepStrictEqual(serviceFrames[index], plainFrames[index], `width ${WIDTHS[index]}`);
    }
  }),
);

it.effect("header frames are byte-identical at every pinned width", () =>
  Effect.gen(function* () {
    // Arrange
    const fixture = makeFixture();
    const { plain, service } = yield* providersOver(fixture);
    const renderOver = (port: typeof plain) =>
      Effect.gen(function* () {
        const renderer = yield* HeaderRenderService;
        const lines: (readonly string[])[] = [];
        for (const width of WIDTHS) {
          const line = yield* renderer.render(width);
          lines.push(line);
        }
        return lines;
      }).pipe(Effect.provide(HeaderRenderServiceLayer(port)));

    // Act
    const plainFrames = yield* renderOver(plain);
    const serviceFrames = yield* renderOver(service);

    // Assert
    for (let index = 0; index < WIDTHS.length; index++) {
      assert.deepStrictEqual(serviceFrames[index], plainFrames[index], `width ${WIDTHS[index]}`);
    }
  }),
);

/** The notify measurement, produced by the service from a scripted clock. */
const measurementOver = Effect.fnUntraced(function* () {
  let now = 0;
  const telemetry = yield* Effect.service(TurnTelemetryService).pipe(
    Effect.provide(TurnTelemetryServiceTestLayer(() => now)),
  );
  const send = (instant: number, input: Parameters<typeof telemetry.handle>[0]) => {
    now = instant;
    return telemetry.handle(input);
  };
  const message = {
    role: "assistant",
    usage: {
      input: 1200,
      output: 400,
      totalTokens: 1740,
      cost: { total: 0.012 },
    },
  };
  const event = <T>(value: unknown): T => value as T;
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
  send(3000, event({ type: "turn_end" }));
  const measurement = send(3000, event({ type: "agent_settled" }));
  assert.ok(measurement !== undefined);
  return measurement;
});

it.effect("the notify line is byte-identical at 30/80/120", () =>
  Effect.gen(function* () {
    // Arrange
    const fixture = makeFixture();
    const { plain, service } = yield* providersOver(fixture);
    const measurement = yield* measurementOver();

    // Act/Assert: each pinned width, composed from each provider's own facts.
    for (const width of [30, 80, 120]) {
      const compose = (port: typeof plain) =>
        composeNotifyLine(measurement, {
          theme: port.facts.theme(),
          config: port.facts.config().telemetry,
          iconMode: port.facts.config().icons.mode,
          width,
        });
      assert.strictEqual(compose(service), compose(plain), `width ${width}`);
    }
    // The width fact itself stays the live terminal width for both providers.
    assert.strictEqual(plain.facts.notifyWidth(), process.stdout.columns ?? 80);
    assert.strictEqual(service.facts.notifyWidth(), plain.facts.notifyWidth());
  }),
);
