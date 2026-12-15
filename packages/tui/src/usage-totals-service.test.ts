// Each test is its own entry point: it builds a fresh layer for one scenario and
// runs its effects inside it, so providing there is the pattern the rule allows.
/* oxlint-disable effecttsgo/strict-effect-provide */
import { assert, beforeEach, it } from "@effect/vitest";
import { themeDouble } from "@ftrdotdev/pi-test-kit";
import { Effect } from "effect";
import { footerCtxDouble } from "../test-support/doubles.ts";
import type { SessionEntry, UsageTotals } from "./state.ts";
import { getUsageTotals, invalidateUsageCache } from "./state.ts";
import { UsageTotalsService, UsageTotalsServiceTestLayer } from "./usage-totals-service.ts";

// ---------------------------------------------------------------------------
// UsageTotalsService — the usage cache as service state, keyed by the session
// generation. The plain adapter (getUsageTotals) stays as the parity oracle
// for plan 1's provider (D13).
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

const serviceOver = (getEntries: () => readonly SessionEntry[], getGeneration: () => number) =>
  Effect.service(UsageTotalsService).pipe(
    Effect.provide(UsageTotalsServiceTestLayer(getEntries, getGeneration)),
  );

const ctxOver = (entries: () => readonly SessionEntry[]) =>
  footerCtxDouble({
    model: {},
    cwd: "/workspace/pi-mono",
    getContextUsage: () => undefined,
    sessionManager: { getEntries: entries },
    ui: { theme: themeDouble() },
  });

// The plain adapter's slot is module-level; every test starts empty.
beforeEach(() => invalidateUsageCache());

it.effect("totals fold assistant usage and ignore other roles", () =>
  Effect.gen(function* () {
    // Arrange
    const entries = fixture();
    const svc = yield* serviceOver(
      () => entries,
      () => 1,
    );

    // Act/Assert: the user entry contributes nothing.
    assert.deepStrictEqual(svc.totals(), EXPECTED);
  }),
);

it.effect("a repeated read with the same entries returns the same object", () =>
  Effect.gen(function* () {
    // Arrange
    const entries = fixture();
    const svc = yield* serviceOver(
      () => entries,
      () => 1,
    );

    // Act
    const first = svc.totals();
    const second = svc.totals();

    // Assert
    assert.strictEqual(second, first);
  }),
);

it.effect("invalidation re-folds the same entries into a new object with equal values", () =>
  Effect.gen(function* () {
    // Arrange
    const entries = fixture();
    const svc = yield* serviceOver(
      () => entries,
      () => 1,
    );
    const before = svc.totals();

    // Act
    svc.invalidate();
    const after = svc.totals();

    // Assert
    assert.notStrictEqual(after, before);
    assert.deepStrictEqual(after, before);
  }),
);

it.effect("a changed entries list is re-folded without an explicit invalidate", () =>
  Effect.gen(function* () {
    // Arrange: two entries, then one more assistant message.
    const entries = fixture();
    const svc = yield* serviceOver(
      () => entries,
      () => 1,
    );
    svc.totals();

    // Act
    entries.push(
      assistant("a3", { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.005 }),
    );
    const totals = svc.totals();

    // Assert: the third entry is included.
    assert.deepStrictEqual(totals, {
      input: 155,
      output: 55,
      cacheRead: 30,
      cacheWrite: 20,
      cost: 0.034999999999999996,
      latestCacheHitRate: 0,
    });
  }),
);

it.effect("a generation change alone drops the cached fold (D4)", () =>
  Effect.gen(function* () {
    // Arrange: identical entries, a generation the test advances.
    const entries = fixture();
    let generation = 1;
    const svc = yield* serviceOver(
      () => entries,
      () => generation,
    );
    const before = svc.totals();

    // Act: no reset call, only the session generation changes.
    generation = 2;
    const after = svc.totals();

    // Assert
    assert.notStrictEqual(after, before);
    assert.deepStrictEqual(after, before);
  }),
);

it.effect("reset drops the cached fold for an identical entries list", () =>
  Effect.gen(function* () {
    // Arrange
    const entries = fixture();
    const svc = yield* serviceOver(
      () => entries,
      () => 1,
    );
    const before = svc.totals();

    // Act
    svc.reset();
    const after = svc.totals();

    // Assert
    assert.notStrictEqual(after, before);
    assert.deepStrictEqual(after, before);
  }),
);

it.effect("the plain adapter and the service instance are independent", () =>
  Effect.gen(function* () {
    // Arrange: the same entries behind both caches.
    const entries = fixture();
    const svc = yield* serviceOver(
      () => entries,
      () => 1,
    );
    const ctx = ctxOver(() => entries);
    const serviceTotals = svc.totals();
    const adapterTotals = getUsageTotals(ctx);

    // Act: clearing the adapter's slot leaves the service's fold alone.
    invalidateUsageCache();

    // Assert: the service holds its object, and both folds agree in value.
    assert.strictEqual(svc.totals(), serviceTotals);
    assert.deepStrictEqual(svc.totals(), adapterTotals);
  }),
);
