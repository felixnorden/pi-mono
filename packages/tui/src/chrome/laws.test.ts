import { assert, it } from "@effect/vitest";
import { themeDouble } from "@ftrdotdev/pi-test-kit";
import { footerCtxDouble } from "../../test-support/doubles.ts";
import {
  glyphCollisions,
  glyphLetterViolations,
  glyphWidthViolations,
} from "../../test-support/glyph-laws.ts";
import { ActivityTracker } from "../activity.ts";
import { GitStatus } from "../commands/git-status.ts";
import { DEFAULT_CONFIG } from "../config.ts";
import { DECLARATIONS, SURFACES } from "./declarations.ts";
import { FACTS, type SurfaceId } from "./facts.ts";
import { planFrame } from "./frame.ts";
import { makePlainChromeProvider } from "./port.ts";
import type { TurnTelemetry } from "../telemetry.ts";
import type { BorderState } from "../ui/editor.ts";
import { Array as EffectArray, Option } from "effect";

const plainTheme = themeDouble();

const ENTRIES = [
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
        cost: { input: 0.02, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.084 },
      },
    },
  },
];

/** A port under `DEFAULT_CONFIG`: every default-enabled fact is resolvable. */
const port = makePlainChromeProvider(
  footerCtxDouble({
    model: {
      provider: "anthropic",
      id: "claude-sonnet-4-0",
      contextWindow: 200000,
      reasoning: true,
    },
    cwd: "/workspace/pi-mono",
    getContextUsage: () => ({ contextWindow: 200000, tokens: 100000, percent: 50 }),
    sessionManager: {
      getCwd: () => "/workspace/pi-mono",
      getEntries: () => ENTRIES,
    },
    ui: { theme: plainTheme },
  }),
  {
    state: () => ({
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
      sessionStartEpoch: 0,
      lastDoneIn: undefined,
      tracker: new ActivityTracker(),
    }),
    config: () => ({ ...DEFAULT_CONFIG }),
    model: () => ({ provider: "Anthropic", model: "claude-sonnet-4-0", effort: "medium" }),
    extensionStatuses: () => new Map(),
  },
);

/** Every turn-scoped quantity non-zero (the default three are the ones shown). */
const TURN_FIXTURE: TurnTelemetry = {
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

const BORDER_FIXTURE: BorderState = {
  statusText: "Working…",
  vimGlyph: "◇",
  scrollHint: "↓ 3 more",
};

const WIDE_WIDTHS = [80, 100, 120];

/** Kept decisions per surface and line, in plan order. */
const keptBySurface = (
  width: number,
): Map<SurfaceId, Map<number, { id: string; width: number; action: string }[]>> => {
  const result = new Map<SurfaceId, Map<number, { id: string; width: number; action: string }[]>>();
  for (const plan of planFrame(port, width, TURN_FIXTURE, BORDER_FIXTURE)) {
    const byLine = new Map<number, { id: string; width: number; action: string }[]>();
    for (const decision of plan.decisions) {
      if (decision.action === "drop") continue;
      const kept = byLine.get(decision.line) ?? [];
      kept.push({ id: decision.id, width: decision.width, action: decision.action });
      byLine.set(decision.line, kept);
    }
    result.set(plan.surface, byLine);
  }
  return result;
};

/** Assert every kept decision reaches its declaration's legible floor. */
const assertDeclaredFloors = (
  bySurface: ReadonlyMap<SurfaceId, ReadonlyMap<number, readonly { id: string; width: number }[]>>,
  width: number,
): void => {
  for (const [surface, byLine] of bySurface) {
    for (const kept of byLine.values()) {
      for (const decision of kept) {
        const declaration = Option.getOrUndefined(
          EffectArray.findFirst(DECLARATIONS[surface], (entry) => entry.id === decision.id),
        );
        assert.ok(declaration, `${surface}/${decision.id}: no declaration`);
        assert.ok(
          decision.width >= declaration.minWidth,
          `width ${width}: ${surface}/${decision.id} kept below its floor`,
        );
      }
    }
  }
};

it("no quantity renders on two surfaces in one frame", () => {
  for (const width of WIDE_WIDTHS) {
    // Arrange: the frame's kept decisions grouped by user-visible quantity.
    const owners = new Map<string, Set<SurfaceId>>();
    for (const plan of planFrame(port, width, TURN_FIXTURE, BORDER_FIXTURE)) {
      for (const decision of plan.decisions) {
        if (decision.action === "drop") continue;
        const quantity = FACTS[decision.fact].quantity;
        const surfaces = owners.get(quantity) ?? new Set<SurfaceId>();
        surfaces.add(plan.surface);
        owners.set(quantity, surfaces);
      }
    }

    // Assert: every quantity has exactly one owning surface; the header is
    // exempt and contributes nothing.
    for (const [quantity, surfaces] of owners) {
      assert.deepStrictEqual(
        [...surfaces],
        [surfaces.values().next().value],
        `width ${width}: ${quantity} rendered on ${EffectArray.join([...surfaces], ", ")}`,
      );
      assert.ok(!surfaces.has("header"), `width ${width}: the header contributed a fact`);
    }
  }
});

it("each surface honours its declared ceiling and floor at wide widths", () => {
  for (const width of WIDE_WIDTHS) {
    const bySurface = keptBySurface(width);
    for (const [surface, byLine] of bySurface) {
      const total = EffectArray.reduce([...byLine.values()], 0, (sum, kept) => sum + kept.length);
      assert.ok(
        total <= SURFACES[surface].maxFields,
        `width ${width}: ${surface} kept ${total} over ${SURFACES[surface].maxFields}`,
      );
    }
    assertDeclaredFloors(bySurface, width);
  }
});

it("each surface keeps its highest-priority field per line at 30 columns", () => {
  // Act: plan the full frame at 30, below the narrow threshold.
  const bySurface = keptBySurface(30);

  // Assert: one field per declared line, the highest priority that reaches
  // its floor.
  assert.deepStrictEqual(
    bySurface
      .get("footer")
      ?.get(1)
      // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
      ?.map((decision) => decision.id),
    ["contextOccupancy"],
  );
  assert.deepStrictEqual(
    bySurface
      .get("footer")
      ?.get(2)
      // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
      ?.map((decision) => decision.id),
    ["modelIdentity"],
  );
  assert.deepStrictEqual(
    bySurface
      .get("notify")
      ?.get(1)
      // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
      ?.map((decision) => decision.id),
    ["turnTps"],
  );
  assert.deepStrictEqual(
    bySurface
      .get("border")
      ?.get(0)
      // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
      ?.map((decision) => decision.id),
    ["editorStatus"],
  );
  for (const byLine of bySurface.values()) {
    for (const kept of byLine.values()) assert.ok(kept.length <= 1);
  }
  assertDeclaredFloors(bySurface, 30);
});

it("the glyph laws still hold after the final table", () => {
  assert.deepStrictEqual(glyphCollisions(), []);
  assert.deepStrictEqual(glyphWidthViolations(), []);
  assert.deepStrictEqual(glyphLetterViolations(), []);
});
