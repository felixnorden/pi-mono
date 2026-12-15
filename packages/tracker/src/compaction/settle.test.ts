/* oxlint-disable effecttsgo/async-function -- the double implements the host's promise-returning hooks */
// Each test is its own entry point: it builds a fresh layer for one scenario and
// runs its effects inside it, so providing there is the pattern the rule allows.
/* oxlint-disable effecttsgo/strict-effect-provide */
import { assert, it } from "@effect/vitest";
import { Array as Arr, Effect, Layer, Record as Rec } from "effect";
import type { ClassifierApi, ClassifierModel, ClassifierResult } from "@earendil-works/pi-ai";
import { NEEDS_CONTEXT_LABEL, NEEDS_NONE_LABEL } from "./classifier.ts";
import { ClassifierGatewayLayer, type ClassifierRegistry } from "./classifier.ts";
import type { CompactionCandidate } from "./candidate.ts";
import { CompletionObserver, CompletionObserverLayer } from "./completion.ts";
import { FootprintRecorder, type ToolEvent } from "./footprint.ts";
import { NudgerLayer } from "./nudge.ts";
import {
  containsSymbol,
  emptyFootprint,
  productionFacts,
  type BatchFootprint,
  type FileProbe,
} from "./observations.ts";
import { acceptedRoute, buildRuleInput, resolveCandidates } from "./rules.ts";
import { SettleDecider, SettleDeciderLayer, type SettleDecision } from "./settle.ts";
import { SmartCompactionSettingsService, defaultSmartCompactionSettings } from "./settings.ts";
import type { SmartCompactionSettings } from "./settings.ts";
import type { ContextUsageReading } from "./thresholds.ts";
import { TodoItem, TodoList, TrackerState } from "../core/domain.ts";

const model: ClassifierModel<ClassifierApi> = {
  id: "@cf/cloudflare/clef-flash",
  name: "clef-flash",
  api: "typesafe-system-one",
  provider: "cloudflare-workers-ai",
  baseUrl: "https://example.invalid",
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  type: "classifier",
  contextWindow: 8192,
};

/** A probe over a path-to-text map. `findSymbol` scans the same map. */
const probeOf = (files: Readonly<Record<string, string>>): FileProbe => ({
  read: (path) => files[path],
  findSymbol: (symbol) =>
    Arr.map(
      Arr.filter(Rec.toEntries(files), ([, text]) => containsSymbol(text, symbol)),
      ([path]) => path,
    ),
});

interface RegistrySpy {
  readonly registry: ClassifierRegistry;
  readonly calls: () => number;
}

/** A registry that answers every question with the given `needs-context` mass. */
const registrySpy = (needsMass: number): RegistrySpy => {
  let calls = 0;
  return {
    calls: () => calls,
    registry: {
      getAvailableOfType: async () => [model],
      classify: async (_model, context) => {
        calls += 1;
        const answers: ClassifierResult["answers"] = {};
        for (const key of Rec.keys(context.questions)) {
          answers[key] = {
            type: "choice",
            choice: needsMass >= 0.5 ? NEEDS_CONTEXT_LABEL : NEEDS_NONE_LABEL,
            probabilities: { [NEEDS_CONTEXT_LABEL]: needsMass, [NEEDS_NONE_LABEL]: 1 - needsMass },
            confidence: 1,
          };
        }
        return {
          api: "typesafe-system-one",
          provider: "typesafe",
          model: "jev-latest",
          answers,
          stopReason: "stop",
          timestamp: 0,
        };
      },
    },
  };
};

const SmartCompactionSettingsTestLayer = (
  overrides: Partial<ReturnType<typeof defaultSmartCompactionSettings>> = {},
): Layer.Layer<SmartCompactionSettingsService> =>
  Layer.succeed(
    SmartCompactionSettingsService,
    SmartCompactionSettingsService.of({
      path: "/tmp/smart-compaction.json",
      load: Effect.succeed({ ...defaultSmartCompactionSettings(), ...overrides }),
    }),
  );

const FootprintRecorderTestLayer = (
  footprint: BatchFootprint,
  options: { readonly emptySnapshot?: boolean } = {},
): Layer.Layer<FootprintRecorder> =>
  Layer.succeed(
    FootprintRecorder,
    FootprintRecorder.of({
      // Untraced: a test stub needs no span.
      capture: Effect.fnUntraced(function* (_event: ToolEvent): Effect.fn.Return<void> {
        yield* Effect.void;
      }),
      // The re-read trap: `consume` returned the captured value, and any later
      // `snapshot` sees an empty recorder.
      snapshot: Effect.succeed(options.emptySnapshot === true ? emptyFootprint() : footprint),
      consume: Effect.succeed(footprint),
    }),
  );

const item = (spec: {
  readonly id: number;
  readonly title: string;
  readonly description?: string;
  readonly done: boolean;
  readonly refs?: TodoItem["refs"];
  readonly produces?: TodoItem["produces"];
}): TodoItem =>
  TodoItem.make({
    id: spec.id,
    title: spec.title,
    description: spec.description ?? "",
    done: spec.done,
    deps: [],
    refs: [...(spec.refs ?? [])],
    produces: [...(spec.produces ?? [])],
  });

/** A copy of `item` with only `done` changed. Fields stay explicit so the class
 * prototype survives; spreading the instance would drop it. */
const withDone = (item: TodoItem, done: boolean): TodoItem =>
  TodoItem.make({
    id: item.id,
    title: item.title,
    description: item.description,
    refs: item.refs,
    produces: item.produces,
    deps: item.deps,
    groups: item.groups,
    done,
  });

const stateOf = (first: TodoItem, candidate: TodoItem, firstDone: boolean): TrackerState =>
  TrackerState.make({
    lists: [
      TodoList.make({
        id: 1,
        name: "Work",
        items: [withDone(first, firstDone), withDone(candidate, false)],
        nextItemId: 3,
      }),
    ],
    activeListId: 1,
    nextListId: 2,
  });

/**
 * Record one completion (item 1) and decide. `candidate` is the ready item the
 * rule table and the classifier judge.
 */
const decide = (input: {
  readonly footprint: BatchFootprint;
  readonly probe: FileProbe;
  readonly spy: RegistrySpy;
  readonly candidate: TodoItem;
  readonly usage?: ContextUsageReading | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Overrides the built states, for a completion that leaves its chunk open. */
  readonly states?: { readonly before: TrackerState; readonly after: TrackerState };
  /** Settings overrides, e.g. a small member cap. */
  readonly settings?: Partial<SmartCompactionSettings>;
  /** True when a later `snapshot` read must see an empty recorder. */
  readonly emptySnapshot?: boolean;
}): Effect.Effect<SettleDecision> => {
  const first = item({
    id: 1,
    title: "first slice",
    description: "the completed work",
    done: true,
  });
  const before = input.states?.before ?? stateOf(first, input.candidate, false);
  const after = input.states?.after ?? stateOf(first, input.candidate, true);
  return Effect.gen(function* () {
    const observer = yield* CompletionObserver;
    yield* observer.record(before, after);
    const decider = yield* SettleDecider;
    return yield* decider.decide({
      registry: input.spy.registry,
      outcome: "completed",
      // Between the floor and the warning threshold: the existing decision runs.
      usage: input.usage ?? { tokens: 200_000, contextWindow: 1_000_000 },
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
  }).pipe(
    Effect.provide(
      SettleDeciderLayer(input.probe).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            CompletionObserverLayer,
            ClassifierGatewayLayer,
            NudgerLayer,
            FootprintRecorderTestLayer(
              input.footprint,
              input.emptySnapshot === true ? { emptySnapshot: true } : {},
            ),
            SmartCompactionSettingsTestLayer(input.settings ?? {}),
          ),
        ),
      ),
    ),
  );
};

const candidate = (overrides: Partial<TodoItem> = {}): TodoItem =>
  item({ id: 2, title: "second step", done: false, ...overrides });

const wrote = (path: string): BatchFootprint => ({
  ...emptyFootprint(),
  wrote: [{ path, spans: [] }],
});

/** The decision compacts the head candidate; the pointer is a long resume text. */
const assertCompacts = (decision: SettleDecision): void => {
  if (decision.kind !== "compact") assert.fail(`expected compact, got ${decision.kind}`);
  assert.include(decision.pointer, "#2");
};

// ---------------------------------------------------------------------------
// The accepted rows decide without the classifier
// ---------------------------------------------------------------------------

it.effect("no declarations and no named batch output compact without a classifier call", () =>
  Effect.gen(function* () {
    const spy = registrySpy(0.1);
    const decision = yield* decide({
      footprint: emptyFootprint(),
      probe: probeOf({}),
      spy,
      candidate: candidate(),
    });
    assertCompacts(decision);
    assert.strictEqual(spy.calls(), 0);
    // No declarations, but the gate reached an unproven boundary: the record
    // names the row and the boundary, with empty declaration arrays.
    assert.strictEqual(decision.record?.rule, "no-visible-link");
    assert.strictEqual(decision.record?.boundary, "unproven");
    assert.strictEqual(decision.record?.step, "component-boundary");
    assert.deepStrictEqual(decision.record?.references, []);
  }),
);

it.effect("a candidate that names a batch output compacts", () =>
  Effect.gen(function* () {
    const spy = registrySpy(0.1);
    const decision = yield* decide({
      footprint: wrote("src/router.ts"),
      probe: probeOf({}),
      spy,
      candidate: candidate({ title: "wire src/router.ts into the app" }),
    });
    assertCompacts(decision);
    assert.strictEqual(spy.calls(), 0);
  }),
);

it.effect("the classifier decides a lost reference while the run signal is live", () => {
  // Constructed outside the Effect program so the run signal is a plain value.
  const signal = new AbortController().signal;
  return Effect.gen(function* () {
    const spy = registrySpy(0.1);
    const decision = yield* decide({
      footprint: { ...emptyFootprint(), deleted: [{ path: "src/a.ts" }] },
      probe: probeOf({}),
      spy,
      signal,
      candidate: candidate({ refs: [{ kind: "path", path: "src/a.ts" }] }),
    });
    // A live signal is not an abort: the gateway must still answer, and the
    // answer must reach the decider. Before the fix this path always kept.
    assert.strictEqual(spy.calls(), 1);
    assertCompacts(decision);
  });
});

// ---------------------------------------------------------------------------
// The floor veto
// ---------------------------------------------------------------------------

it.effect("a settle that would compact keeps the context when usage is below the floor", () =>
  Effect.gen(function* () {
    const spy = registrySpy(0.1);
    const decision = yield* decide({
      footprint: emptyFootprint(),
      probe: probeOf({}),
      spy,
      candidate: candidate(),
      // Defaults: floor 100,000 and window 1,000,000.
      usage: { tokens: 99_999, contextWindow: 1_000_000 },
    });
    assert.strictEqual(decision.kind, "keep");
    // Below the floor the rules never run, so the classifier is not asked.
    assert.strictEqual(spy.calls(), 0);
  }),
);

it.effect("a settle with null or unknown usage keeps the context", () =>
  Effect.gen(function* () {
    for (const usage of [
      { tokens: null, contextWindow: 1_000_000 },
      { tokens: 900_000, contextWindow: 0 },
      { tokens: 900_000, contextWindow: Number.NaN },
    ] satisfies ReadonlyArray<ContextUsageReading>) {
      const spy = registrySpy(0.1);
      const decision = yield* decide({
        footprint: emptyFootprint(),
        probe: probeOf({}),
        spy,
        candidate: candidate(),
        usage,
      });
      assert.strictEqual(decision.kind, "keep");
      assert.strictEqual(spy.calls(), 0);
    }
  }),
);

it.effect("a settle between the floor and the warning band still runs the existing decision", () =>
  Effect.gen(function* () {
    const spy = registrySpy(0.1);
    const decision = yield* decide({
      footprint: emptyFootprint(),
      probe: probeOf({}),
      spy,
      candidate: candidate(),
      usage: { tokens: 200_000, contextWindow: 1_000_000 },
    });
    assertCompacts(decision);
  }),
);

// ---------------------------------------------------------------------------
// The component boundary gate
// ---------------------------------------------------------------------------

/** A two-item state whose items are the given list's items, done flags set. */
const stateOfList = (list: TodoList, doneIds: readonly number[]): TrackerState =>
  TrackerState.make({
    lists: [
      TodoList.make({
        id: list.id,
        name: list.name,
        nextItemId: list.nextItemId,
        items: Arr.map(list.items, (entry) =>
          withDone(entry, doneIds.includes(entry.id) || entry.done),
        ),
      }),
    ],
    activeListId: 1,
    nextListId: 2,
  });

/**
 * A group-fused pair (1 and 2) plus a separate open item 3. Completing item 1
 * leaves the fused chunk open, which is the mid-component case.
 */
const openFusedList = (): TodoList =>
  TodoList.make({
    id: 1,
    name: "Work",
    nextItemId: 4,
    items: [
      TodoItem.make({ id: 1, title: "one", done: false, deps: [], groups: ["Work:2"] }),
      TodoItem.make({ id: 2, title: "two", done: false, deps: [], groups: ["Work:1"] }),
      TodoItem.make({ id: 3, title: "three", done: false, deps: [], groups: [] }),
    ],
  });

/**
 * A group-fused closed chunk (1, 2 and 3) plus a separate open item 4. Items 2
 * and 3 are already done, so completing item 1 closes the chunk; with a cap of
 * 2 it is truncated.
 */
const closingFusedList = (): TodoList =>
  TodoList.make({
    id: 1,
    name: "Work",
    nextItemId: 5,
    items: [
      TodoItem.make({
        id: 1,
        title: "one",
        done: false,
        deps: [],
        groups: ["Work:2", "Work:3"],
      }),
      TodoItem.make({ id: 2, title: "two", done: true, deps: [], groups: ["Work:1"] }),
      TodoItem.make({ id: 3, title: "three", done: true, deps: [], groups: ["Work:1"] }),
      TodoItem.make({ id: 4, title: "four", done: false, deps: [], groups: [] }),
    ],
  });

it.effect("a proven boundary compacts the closed chunk without a classifier call", () =>
  Effect.gen(function* () {
    const spy = registrySpy(0.1);
    const decision = yield* decide({
      footprint: wrote("src/a.ts"),
      probe: probeOf({ "src/a.ts": "export {};" }),
      spy,
      candidate: candidate(),
    });
    assertCompacts(decision);
    assert.strictEqual(spy.calls(), 0);
  }),
);

it.effect("an unproven boundary still calls the classifier once", () =>
  Effect.gen(function* () {
    const spy = registrySpy(0.9);
    const decision = yield* decide({
      footprint: emptyFootprint(),
      probe: probeOf({}),
      spy,
      candidate: candidate({ refs: [{ kind: "path", path: "src/gone.ts" }] }),
    });
    assert.strictEqual(spy.calls(), 1);
    assert.strictEqual(decision.kind, "keep");
    assert.strictEqual(decision.record?.boundary, "unproven");
  }),
);

it.effect("the floor veto runs before the gate, so a provable boundary below the floor keeps", () =>
  Effect.gen(function* () {
    const spy = registrySpy(0.1);
    const decision = yield* decide({
      footprint: wrote("src/a.ts"),
      probe: probeOf({ "src/a.ts": "export {};" }),
      spy,
      candidate: candidate(),
      usage: { tokens: 1_000, contextWindow: 1_000_000 },
    });
    assert.strictEqual(decision.kind, "keep");
    assert.strictEqual(spy.calls(), 0);
    // Nothing was declared, so the floor veto writes nothing.
    assert.isUndefined(decision.record);
  }),
);

it.effect("a floor veto whose head declared something still writes the record", () =>
  Effect.gen(function* () {
    const spy = registrySpy(0.1);
    const decision = yield* decide({
      footprint: wrote("src/a.ts"),
      probe: probeOf({ "src/a.ts": "export {};" }),
      spy,
      candidate: candidate({ refs: [{ kind: "path", path: "src/a.ts" }] }),
      usage: { tokens: 1_000, contextWindow: 1_000_000 },
    });
    assert.strictEqual(decision.kind, "keep");
    assert.strictEqual(decision.record?.boundary, "floor-veto");
    assert.strictEqual(decision.record?.step, "component-boundary");
    assert.deepStrictEqual(decision.record?.references, [
      { kind: "path", path: "src/a.ts", state: "readable" },
    ]);
  }),
);

it.effect("a mid-component settle at or above the warning band returns one nudge", () =>
  Effect.gen(function* () {
    const spy = registrySpy(0.1);
    const list = openFusedList();
    const decision = yield* decide({
      footprint: wrote("src/a.ts"),
      probe: probeOf({ "src/a.ts": "export {};" }),
      spy,
      candidate: candidate(),
      states: { before: stateOfList(list, []), after: stateOfList(list, [1]) },
      usage: { tokens: 500_000, contextWindow: 1_000_000 },
    });
    assert.strictEqual(decision.kind, "nudge");
    if (decision.kind !== "nudge") return;
    assert.include(decision.message, "nothing was compacted");
    assert.include(decision.notice, "group ‹1›");
    assert.strictEqual(spy.calls(), 0);
  }),
);

it.effect("a mid-component settle below the warning band keeps the context silently", () =>
  Effect.gen(function* () {
    const spy = registrySpy(0.1);
    const list = openFusedList();
    const decision = yield* decide({
      footprint: wrote("src/a.ts"),
      probe: probeOf({ "src/a.ts": "export {};" }),
      spy,
      candidate: candidate(),
      states: { before: stateOfList(list, []), after: stateOfList(list, [1]) },
      usage: { tokens: 200_000, contextWindow: 1_000_000 },
    });
    assert.strictEqual(decision.kind, "keep");
    assert.strictEqual(spy.calls(), 0);
  }),
);

it.effect("a truncated chunk keeps the context and carries the notice", () =>
  Effect.gen(function* () {
    const spy = registrySpy(0.1);
    const list = closingFusedList();
    const decision = yield* decide({
      footprint: wrote("src/a.ts"),
      probe: probeOf({ "src/a.ts": "export {};" }),
      spy,
      candidate: candidate(),
      states: { before: stateOfList(list, [2, 3]), after: stateOfList(list, [1, 2, 3]) },
      usage: { tokens: 200_000, contextWindow: 1_000_000 },
      settings: { maxCandidates: 2 },
    });
    assert.strictEqual(decision.kind, "keep");
    if (decision.kind !== "keep") return;
    assert.strictEqual(
      decision.notice,
      "Group ‹1› finished, but it has 3 items and the limit is 2, so the context was kept. Clear the group edges with groups: [], or raise Max items judged.",
    );
    assert.notInclude(decision.notice, "Split the group");
    assert.include(decision.notice, "groups: []");
    assert.strictEqual(spy.calls(), 0);
    assert.strictEqual(decision.record?.boundary, "truncated");
  }),
);

it.effect("a decision compacts on the captured footprint even though a re-read is empty", () =>
  Effect.gen(function* () {
    const spy = registrySpy(0.1);
    const decision = yield* decide({
      footprint: wrote("src/a.ts"),
      probe: probeOf({ "src/a.ts": "export {};" }),
      spy,
      candidate: candidate(),
      emptySnapshot: true,
    });
    assertCompacts(decision);
    assert.strictEqual(spy.calls(), 0);
  }),
);

it.effect("the decision record carries the proven boundary", () =>
  Effect.gen(function* () {
    const spy = registrySpy(0.1);
    const decision = yield* decide({
      footprint: wrote("src/a.ts"),
      probe: probeOf({ "src/a.ts": "export {};" }),
      spy,
      candidate: candidate({ refs: [{ kind: "path", path: "src/a.ts" }] }),
    });
    assertCompacts(decision);
    assert.strictEqual(decision.record?.boundary, "proven");
    assert.strictEqual(decision.record?.step, "component-boundary");
    // The candidate reference is a classifier field: the proven path never
    // reached the classifier, so the record carries no candidate row.
    assert.strictEqual(decision.record?.candidateRef, undefined);
    assert.strictEqual(decision.record?.rule, undefined);
    assert.strictEqual(decision.record?.verdict, undefined);
  }),
);

// ---------------------------------------------------------------------------
// Observe-only rows keep the classifier in the loop
// ---------------------------------------------------------------------------

it.effect("a readable declared reference reports but does not compact", () =>
  Effect.gen(function* () {
    const spy = registrySpy(0.9);
    const decision = yield* decide({
      footprint: { ...emptyFootprint(), read: ["src/a.ts"] },
      probe: probeOf({ "src/a.ts": "export {};" }),
      spy,
      candidate: candidate({ refs: [{ kind: "path", path: "src/a.ts" }] }),
    });
    assert.strictEqual(spy.calls(), 1);
    assert.strictEqual(decision.kind, "keep");
    // The declared decision carries the raw row and the resolved state.
    assert.strictEqual(decision.record?.rule, "reference-is-readable");
    assert.deepStrictEqual(decision.record?.references, [
      { kind: "path", path: "src/a.ts", state: "readable" },
    ]);
  }),
);

it.effect("a lost declared reference is reported and the classifier decides", () =>
  Effect.gen(function* () {
    const spy = registrySpy(0.9);
    const decision = yield* decide({
      footprint: { ...emptyFootprint(), deleted: [{ path: "src/a.ts" }] },
      probe: probeOf({}),
      spy,
      candidate: candidate({ refs: [{ kind: "path", path: "src/a.ts" }] }),
    });
    assert.strictEqual(spy.calls(), 1);
    assert.strictEqual(decision.kind, "keep");
  }),
);

it.effect("after a restore, a declared reference abstains and the classifier decides", () =>
  Effect.gen(function* () {
    const spy = registrySpy(0.9);
    const decision = yield* decide({
      footprint: emptyFootprint(),
      probe: probeOf({ "src/a.ts": "export {};" }),
      spy,
      candidate: candidate({ refs: [{ kind: "path", path: "src/a.ts" }] }),
    });
    assert.strictEqual(spy.calls(), 1);
    assert.strictEqual(decision.kind, "keep");
  }),
);

it.effect("after a restore, a declared product resolves by disk existence", () =>
  Effect.gen(function* () {
    const spy = registrySpy(0.9);
    const decision = yield* decide({
      footprint: emptyFootprint(),
      probe: probeOf({ "docs/plan.md": "# Plan" }),
      spy,
      candidate: candidate({ produces: [{ path: "docs/plan.md" }] }),
    });
    assert.strictEqual(spy.calls(), 1);
    assert.strictEqual(decision.kind, "keep");
  }),
);

it.effect("a declared symbol found in two workspace files abstains", () =>
  Effect.gen(function* () {
    const spy = registrySpy(0.9);
    const decision = yield* decide({
      footprint: { ...emptyFootprint(), read: ["src/a.ts"] },
      probe: probeOf({ "src/a.ts": "nothing", "src/b.ts": "route()", "src/c.ts": "route()" }),
      spy,
      candidate: candidate({ refs: [{ kind: "path", path: "src/a.ts", symbol: "route" }] }),
    });
    assert.strictEqual(spy.calls(), 1);
    assert.strictEqual(decision.kind, "keep");
  }),
);

it.effect("a row outside the accepted set keeps the classifier in the loop", () =>
  Effect.gen(function* () {
    const spy = registrySpy(0.1);
    const decision = yield* decide({
      footprint: { ...emptyFootprint(), read: ["src/a.ts"] },
      probe: probeOf({ "src/a.ts": "export {};" }),
      spy,
      candidate: candidate({ refs: [{ kind: "path", path: "src/a.ts" }] }),
    });
    assert.strictEqual(spy.calls(), 1);
    assertCompacts(decision);
  }),
);

it.effect("a disabled setting keeps the context without a classifier call", () =>
  Effect.gen(function* () {
    const spy = registrySpy(0.1);
    const first = item({
      id: 1,
      title: "first slice",
      description: "the completed work",
      done: true,
    });
    const before = stateOf(first, candidate(), false);
    const after = stateOf(first, candidate(), true);
    const decision = yield* Effect.gen(function* () {
      const observer = yield* CompletionObserver;
      yield* observer.record(before, after);
      const decider = yield* SettleDecider;
      return yield* decider.decide({ registry: spy.registry, outcome: "completed" });
    }).pipe(
      Effect.provide(
        SettleDeciderLayer(probeOf({})).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              CompletionObserverLayer,
              ClassifierGatewayLayer,
              NudgerLayer,
              FootprintRecorderTestLayer(emptyFootprint()),
              SmartCompactionSettingsTestLayer({ enabled: false }),
            ),
          ),
        ),
      ),
    );
    assert.strictEqual(spy.calls(), 0);
    assert.strictEqual(decision.kind, "keep");
  }),
);

// The product state must really be `exists`, so the restore test cannot pass
// by accident; `resolveCandidates` reads the disk for it.
it("a product that exists on disk resolves to exists and grants no compact row", () => {
  const candidate: CompactionCandidate = {
    class: "ready-queue",
    listName: "Work",
    id: 2,
    text: "second step",
    completed: [],
    produces: [{ path: "docs/plan.md" }],
  };
  const facts = resolveCandidates(
    [candidate],
    emptyFootprint(),
    probeOf({ "docs/plan.md": "# Plan" }),
  )[0]!;
  assert.deepStrictEqual(facts.products, [{ product: { path: "docs/plan.md" }, state: "exists" }]);
  assert.deepStrictEqual(
    acceptedRoute(buildRuleInput(facts, productionFacts([], emptyFootprint(), candidate.text))),
    { verdict: "abstain", rule: "declarations-unresolved" },
  );
});

// ---------------------------------------------------------------------------
// The classifier judges the next chunk
// ---------------------------------------------------------------------------

it.effect("a decision sends one classifier call over the next chunk", () =>
  Effect.gen(function* () {
    const contexts: Array<{ state: any; questions: Record<string, unknown> }> = [];
    let calls = 0;
    const registry: ClassifierRegistry = {
      getAvailableOfType: async () => [model],
      classify: async (_model, context) => {
        calls += 1;
        contexts.push(context as never);
        const answers: ClassifierResult["answers"] = {};
        for (const key of Rec.keys(context.questions)) {
          answers[key] = {
            type: "choice",
            choice: NEEDS_CONTEXT_LABEL,
            probabilities: { [NEEDS_CONTEXT_LABEL]: 0.9, [NEEDS_NONE_LABEL]: 0.1 },
            confidence: 1,
          };
        }
        return {
          api: "typesafe-system-one",
          provider: "typesafe",
          model: "jev-latest",
          answers,
          stopReason: "stop",
          timestamp: 0,
        };
      },
    };
    // A two-item next chunk (2 depends on 1, 3 depends on 2); the completion of
    // item 1 leaves both members judged on the unproven path.
    const list = TodoList.make({
      id: 1,
      name: "Work",
      nextItemId: 4,
      items: [
        TodoItem.make({ id: 1, title: "first", done: false, deps: [] }),
        TodoItem.make({ id: 2, title: "second", done: false, deps: ["Work:1"] }),
        TodoItem.make({ id: 3, title: "third", done: false, deps: ["Work:2"] }),
      ],
    });
    const before = stateOfList(list, []);
    const after = stateOfList(list, [1]);

    const decision = yield* decide({
      footprint: emptyFootprint(),
      probe: probeOf({}),
      spy: { registry, calls: () => calls },
      candidate: candidate(),
      states: { before, after },
    });

    assert.strictEqual(calls, 1);
    assert.strictEqual(decision.kind, "keep");
    const digest = contexts[0]!.state;
    assert.deepStrictEqual(digest.chunk.members, ["Work:2", "Work:3"]);
    assert.strictEqual(digest.chunk.remaining, 2);
    assert.strictEqual(digest.marker, "Work:2");
    assert.deepStrictEqual(Rec.keys(contexts[0]!.questions), [
      "needsCompletedContext.Work_2.0",
      "needsCompletedContext.Work_3.1",
    ]);
    // The rules still read the marker candidate: it declares nothing, so the
    // accepted row decides and the classifier never runs.
    assert.strictEqual(decision.record?.candidateRef, "Work:2");
  }),
);
