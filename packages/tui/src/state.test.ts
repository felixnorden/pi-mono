import { assert, beforeEach, it } from "@effect/vitest";
import { themeDouble } from "@ftrdotdev/pi-test-kit";
import { footerCtxDouble } from "../test-support/doubles.ts";
import type { FooterState, SessionEntry, UsageTotals } from "./state.ts";
import { createInitialState, getUsageTotals, invalidateUsageCache } from "./state.ts";
import { GitStatus } from "./commands/git-status.ts";

it("createInitialState seeds git with an all-zero empty status", () => {
  assert.deepStrictEqual(createInitialState().git, GitStatus.empty());
});

it("createInitialState starts with a fresh tracker and no done figure", () => {
  const s: FooterState = createInitialState();
  assert.strictEqual(s.lastDoneIn, undefined);
  assert.strictEqual(s.tracker.isRunOpen(), false);
  assert.strictEqual(s.tracker.isWaiting(), false);
  assert.deepStrictEqual(s.tracker.breakdown(0), { inference: 0, tool: 0, wait: 0, total: 0 });
});

// ---------------------------------------------------------------------------
// getUsageTotals — characterisation of the module cache the service replaces
// (D1). The adapter stays as the plain provider's parity oracle (D13).
// ---------------------------------------------------------------------------

/** pi's session entries carry more fields than the fold reads; one documented cast. */
const entry = (value: unknown): SessionEntry => value as SessionEntry;

interface ScriptedUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

const assistant = (id: string, usage: ScriptedUsage): SessionEntry =>
  entry({
    type: "message",
    id,
    parentId: null,
    timestamp: `t-${id}`,
    message: {
      role: "assistant",
      content: [],
      usage: {
        input: usage.input,
        output: usage.output,
        cacheRead: usage.cacheRead,
        cacheWrite: usage.cacheWrite,
        totalTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
        cost: { total: usage.cost },
      },
    },
  });

const user = (id: string): SessionEntry =>
  entry({
    type: "message",
    id,
    parentId: null,
    timestamp: `t-${id}`,
    message: { role: "user", content: [] },
  });

const recordedUsage = (id: string, usage: ScriptedUsage): SessionEntry =>
  entry({
    type: "usage",
    id,
    parentId: null,
    timestamp: `t-${id}`,
    kind: "subagent",
    provider: "stub",
    model: "stub-1",
    usage: {
      input: usage.input,
      output: usage.output,
      cacheRead: usage.cacheRead,
      cacheWrite: usage.cacheWrite,
      totalTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
      cost: { total: usage.cost },
    },
  });

const ctxOver = (entries: () => readonly SessionEntry[]) =>
  footerCtxDouble({
    model: {},
    cwd: "/workspace/pi-mono",
    getContextUsage: () => undefined,
    sessionManager: { getEntries: entries },
    ui: { theme: themeDouble() },
  });

const EXPECTED: UsageTotals = {
  input: 150,
  output: 50,
  cacheRead: 30,
  cacheWrite: 20,
  cost: 0.03,
  latestCacheHitRate: 30,
};

const fixture = () => [
  assistant("a1", { input: 100, output: 40, cacheRead: 0, cacheWrite: 0, cost: 0.01 }),
  user("u1"),
  assistant("a2", { input: 50, output: 10, cacheRead: 30, cacheWrite: 20, cost: 0.02 }),
];

// The cache is a single module slot, so every test starts empty.
beforeEach(() => invalidateUsageCache());

it("the totals fold assistant usage and ignore other roles", () => {
  // Arrange
  const ctx = ctxOver(() => fixture());

  // Act/Assert: the user entry contributes nothing.
  assert.deepStrictEqual(getUsageTotals(ctx), EXPECTED);
});

it("recorded usage entries count toward totals but not the cache-hit rate", () => {
  // Arrange: Pi writes cache-warming and subagent usage as `usage` entries.
  const ctx = ctxOver(() => [
    ...fixture(),
    recordedUsage("g1", { input: 0, output: 2, cacheRead: 500, cacheWrite: 0, cost: 0.5 }),
  ]);

  // Act
  const totals = getUsageTotals(ctx);

  // Assert: tokens and cost add, the hit rate stays the assistant messages'.
  assert.deepStrictEqual(totals, {
    ...EXPECTED,
    output: 52,
    cacheRead: 530,
    cost: 0.53,
  });
});

it("a repeated read with the same entries returns the same object", () => {
  // Arrange
  const ctx = ctxOver(() => fixture());

  // Act
  const first = getUsageTotals(ctx);
  const second = getUsageTotals(ctx);

  // Assert
  assert.strictEqual(second, first);
});

it("invalidation re-folds the same entries into a new object with equal values", () => {
  // Arrange
  const ctx = ctxOver(() => fixture());
  const before = getUsageTotals(ctx);

  // Act
  invalidateUsageCache();
  const after = getUsageTotals(ctx);

  // Assert
  assert.notStrictEqual(after, before);
  assert.deepStrictEqual(after, before);
});

it("a changed entries list is re-folded without an explicit invalidate", () => {
  // Arrange: two entries, then one more assistant message.
  const entries = fixture();
  const ctx = ctxOver(() => entries);
  getUsageTotals(ctx);

  // Act
  entries.push(assistant("a3", { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.005 }));
  const totals = getUsageTotals(ctx);

  // Assert: IEEE addition of the three totals, exactly as the fold computes it.
  assert.deepStrictEqual(totals, {
    input: 155,
    output: 55,
    cacheRead: 30,
    cacheWrite: 20,
    cost: 0.034999999999999996,
    latestCacheHitRate: 0,
  });
});
