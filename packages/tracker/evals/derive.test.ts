import { assert, it } from "@effect/vitest";
import {
  Array as EffectArray,
  Option,
  Record as EffectRecord,
  String as EffectString,
} from "effect";
import {
  TodoItem,
  TodoList,
  TrackerState,
  type DeclaredProduct,
  type DeclaredReference,
} from "../src/core/domain.ts";
import type { BoundaryKind } from "../src/compaction/boundary.ts";
import type { DecisionRecord } from "../src/compaction/decision-record.ts";
import { boundaryAfter, deriveEvents, type TimedSnapshot } from "./derive.ts";
import type { TimedDecision } from "./session.ts";

interface ItemSpec {
  readonly id: number;
  readonly title: string;
  readonly description?: string;
  readonly refs?: readonly DeclaredReference[];
  readonly produces?: readonly DeclaredProduct[];
  readonly done: boolean;
  readonly deps?: readonly string[];
  readonly groups?: readonly string[];
}

const listWith = (items: readonly ItemSpec[], name = "Work", id = 1): TodoList =>
  TodoList.make({
    id,
    name,
    nextItemId: items.length + 1,
    items: EffectArray.map(items, (item) =>
      TodoItem.make({
        id: item.id,
        title: item.title,
        description: item.description ?? "",
        refs: item.refs ?? [],
        produces: item.produces ?? [],
        done: item.done,
        deps: item.deps ?? [],
        groups: item.groups ?? [],
      }),
    ),
  });

const stateOf = (lists: readonly TodoList[], activeListId: number | null = 1): TrackerState =>
  TrackerState.make({ lists: [...lists], activeListId, nextListId: lists.length + 1 });

const at = (snapshot: TrackerState, time: string): TimedSnapshot => ({ at: time, state: snapshot });

it("carries an item's declarations into the list view", () => {
  const refs: readonly DeclaredReference[] = [{ kind: "path", path: "src/a.ts" }];
  const produces: readonly DeclaredProduct[] = [{ path: "docs/out.md" }];
  const before = stateOf([
    listWith([
      { id: 1, title: "first", done: false },
      { id: 2, title: "second", refs, produces, done: false },
    ]),
  ]);
  const after = stateOf([
    listWith([
      { id: 1, title: "first", done: true },
      { id: 2, title: "second", refs, produces, done: false },
    ]),
  ]);
  const events = deriveEvents([at(before, "t0"), at(after, "t1")], 16);
  assert.deepStrictEqual(events[0]!.items[1]!.refs, refs);
  assert.deepStrictEqual(events[0]!.items[1]!.produces, produces);
});

it("derives one event per open to done transition", () => {
  const before = stateOf([
    listWith([
      { id: 1, title: "first", done: false },
      { id: 2, title: "second", done: false },
    ]),
  ]);
  const after = stateOf([
    listWith([
      { id: 1, title: "first", done: true },
      { id: 2, title: "second", done: false },
    ]),
  ]);
  const events = deriveEvents([at(before, "t0"), at(after, "t1")], 16);
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0]!.index, 0);
  assert.strictEqual(events[0]!.at, "t1");
  assert.deepStrictEqual(events[0]!.completedItemIds, [1]);
  assert.deepStrictEqual(events[0]!.completed, [{ ref: "Work:1", text: "first" }]);
  assert.deepStrictEqual(events[0]!.candidates, [
    {
      ref: "Work:2",
      text: "second",
      class: "ready-queue",
      relationship: "independent of group ‹2› (head Work:2)",
      chunk: { name: "Work", members: ["Work:2"], remaining: 1, ordinal: 2 },
    },
  ]);
  // The event carries the next chunk and the batch it follows.
  assert.deepStrictEqual(events[0]!.chunk, {
    name: "Work",
    members: ["Work:2"],
    remaining: 1,
    ordinal: 2,
  });
  assert.strictEqual(events[0]!.marker, "Work:2");
  assert.deepStrictEqual(events[0]!.justCompleted, ["Work:1"]);
});

it("carries a candidate's description and declarations into the event", () => {
  const refs: readonly DeclaredReference[] = [
    { kind: "path", path: "src/a.ts", symbol: "route" },
    { kind: "decision", topic: "storage shape" },
  ];
  const produces: readonly DeclaredProduct[] = [{ path: ".qrspi/outlines/x.md" }];
  const before = stateOf([listWith([{ id: 1, title: "first", done: false }])]);
  const after = stateOf([
    listWith([
      { id: 1, title: "first", done: true },
      { id: 2, title: "second", description: "detail", refs, produces, done: false },
    ]),
  ]);
  const events = deriveEvents([at(before, "t0"), at(after, "t1")], 16);
  assert.deepStrictEqual(events[0]!.candidates[0], {
    ref: "Work:2",
    text: "second",
    description: "detail",
    class: "ready-queue",
    relationship: "independent of group ‹2› (head Work:2)",
    refs,
    produces,
    chunk: { name: "Work", members: ["Work:2"], remaining: 1, ordinal: 2 },
  });
});

it("stores the candidate's full description, not the digest cut", () => {
  const long = EffectString.repeat("a", 450);
  const before = stateOf([listWith([{ id: 1, title: "first", done: false }])]);
  const after = stateOf([
    listWith([
      { id: 1, title: "first", done: true },
      { id: 2, title: "second", description: long, done: false },
    ]),
  ]);
  const events = deriveEvents([at(before, "t0"), at(after, "t1")], 16);
  assert.strictEqual(events[0]!.candidates[0]!.description, long);
});

it("carries an item description through the event and the completed batch", () => {
  const before = stateOf([
    listWith([{ id: 1, title: "first", description: "detail", done: false }]),
  ]);
  const after = stateOf([listWith([{ id: 1, title: "first", description: "detail", done: true }])]);
  const events = deriveEvents([at(before, "t0"), at(after, "t1")], 16);
  assert.deepStrictEqual(events[0]!.completed, [
    { ref: "Work:1", text: "first", description: "detail" },
  ]);
  assert.deepStrictEqual(events[0]!.items[0], {
    id: 1,
    text: "first",
    description: "detail",
    done: true,
    deps: [],
  });
});

it("emits no event when nothing completes", () => {
  const before = stateOf([listWith([{ id: 1, title: "first", done: false }])]);
  const after = stateOf([listWith([{ id: 1, title: "first", done: false }])]);
  assert.deepStrictEqual(deriveEvents([at(before, "t0"), at(after, "t1")], 16), []);
});

it("emits no event for a completion in a list that is not active", () => {
  const work = listWith([{ id: 1, title: "first", done: false }], "Work", 1);
  const side = listWith([{ id: 1, title: "side", done: false }], "Side", 2);
  const before = stateOf([work, side], 1);
  const sideDone = listWith([{ id: 1, title: "side", done: true }], "Side", 2);
  const after = stateOf([work, sideDone], 1);
  assert.deepStrictEqual(deriveEvents([at(before, "t0"), at(after, "t1")], 16), []);
});

it("judges the next chunk only and classes its members by reachability", () => {
  const items = (done: readonly number[]): ItemSpec[] => [
    { id: 1, title: "root", done: done.includes(1) },
    { id: 2, title: "dependent", done: done.includes(2), deps: ["Work:1"] },
    { id: 3, title: "second hop", done: done.includes(3), deps: ["Work:2"] },
    { id: 4, title: "independent", done: done.includes(4), deps: ["Work:1"] },
  ];
  const event = deriveEvents(
    [at(stateOf([listWith(items([]))]), "t0"), at(stateOf([listWith(items([1]))]), "t1")],
    16,
  )[0]!;

  // The marker heads the chain; the item that leaves the seam is another chunk.
  assert.deepStrictEqual(
    EffectArray.map(event.candidates, (candidate) => [candidate.ref, candidate.class]),
    [
      ["Work:2", "dependent-successor"],
      ["Work:3", "dependent-successor"],
    ],
  );
  assert.strictEqual(event.declaredDeps, 3);
  assert.strictEqual(event.frontier, 2);
});

it("asks a dependent successor about the item it depends on", () => {
  const before = stateOf([
    listWith([
      { id: 1, title: "root", done: false },
      { id: 2, title: "dependent", done: false, deps: ["Work:1"] },
    ]),
  ]);
  const after = stateOf([
    listWith([
      { id: 1, title: "root", done: true },
      { id: 2, title: "dependent", done: false, deps: ["Work:1"] },
    ]),
  ]);
  const event = deriveEvents([at(before, "t0"), at(after, "t1")], 16)[0]!;
  assert.strictEqual(event.questions.length, 1);
  assert.match(event.questions[0]!.instructions, /the head of group ‹1›/);
  assert.match(event.questions[0]!.instructions, /it follows/);
  assert.deepStrictEqual(EffectRecord.keys(event.questions[0]!.criteria), [
    "needs-context",
    "stands-alone",
  ]);
});

it("asks a head that follows nothing about the completed batch", () => {
  const before = stateOf([
    listWith([
      { id: 1, title: "root", done: false },
      { id: 2, title: "independent", done: false },
    ]),
  ]);
  const after = stateOf([
    listWith([
      { id: 1, title: "root", done: true },
      { id: 2, title: "independent", done: false },
    ]),
  ]);
  const event = deriveEvents([at(before, "t0"), at(after, "t1")], 16)[0]!;
  assert.strictEqual(/depends on/.test(event.questions[0]!.instructions), false);
  assert.match(event.questions[0]!.instructions, /completed work/);
});

it("caps the stored chunk members and keeps the chunk's true remaining count", () => {
  const items = (done: readonly number[]): ItemSpec[] =>
    EffectArray.map([1, 2, 3, 4, 5], (id) => ({
      id,
      title: `item ${id}`,
      done: done.includes(id),
      // One chain, so every open member is in the marker's chunk.
      ...(id === 1 ? {} : { deps: [`Work:${id - 1}`] }),
    }));
  const event = deriveEvents(
    [at(stateOf([listWith(items([]))]), "t0"), at(stateOf([listWith(items([1]))]), "t1")],
    2,
  )[0]!;
  assert.strictEqual(event.candidates.length, 2);
  assert.strictEqual(event.questions.length, 2);
  assert.deepStrictEqual(
    EffectArray.map(event.candidates, (candidate) => candidate.ref),
    ["Work:2", "Work:3"],
  );
  assert.strictEqual(event.chunk?.remaining, 4);
});

it("keeps the completed batch when the frontier is empty", () => {
  const before = stateOf([
    listWith([
      { id: 1, title: "first", done: false },
      { id: 2, title: "second", done: false },
    ]),
  ]);
  const after = stateOf([
    listWith([
      { id: 1, title: "first", done: true },
      { id: 2, title: "second", done: true },
    ]),
  ]);
  const event = deriveEvents([at(before, "t0"), at(after, "t1")], 16)[0]!;
  assert.deepStrictEqual(event.completed, [
    { ref: "Work:1", text: "first" },
    { ref: "Work:2", text: "second" },
  ]);
  assert.deepStrictEqual(event.candidates, []);
  assert.strictEqual(event.frontier, 0);
  assert.strictEqual(event.doneCount, 2);
  assert.strictEqual(event.openCount, 0);
});

it("reports the list shape at the event", () => {
  const before = stateOf([
    listWith([
      { id: 1, title: "first", done: false },
      { id: 2, title: "second", done: true },
      { id: 3, title: "third", done: false, deps: ["Work:2"] },
    ]),
  ]);
  const after = stateOf([
    listWith([
      { id: 1, title: "first", done: true },
      { id: 2, title: "second", done: true },
      { id: 3, title: "third", done: false, deps: ["Work:2"] },
    ]),
  ]);
  const event = deriveEvents([at(before, "t0"), at(after, "t1")], 16)[0]!;
  assert.strictEqual(event.itemCount, 3);
  assert.strictEqual(event.openCount, 1);
  assert.strictEqual(event.doneCount, 2);
  assert.strictEqual(event.declaredDeps, 1);
  assert.strictEqual(event.listName, "Work");
});

it("emits no event when only the active list changes", () => {
  const work = listWith([{ id: 1, title: "open", done: false }], "Work", 1);
  const side = listWith([{ id: 1, title: "already done", done: true }], "Side", 2);
  const before = stateOf([work, side], 1);
  const after = stateOf([work, side], 2);
  // `completedInActiveList` reads the *new* active list's previous state, so a
  // list switch reports none of that list's pre-existing done items.
  assert.deepStrictEqual(deriveEvents([at(before, "t0"), at(after, "t1")], 16), []);
});

it("carries every list item in list order", () => {
  const before = stateOf([
    listWith([
      { id: 1, title: "first", done: false },
      { id: 2, title: "second", done: true },
      { id: 3, title: "third", done: false, deps: ["Work:2"] },
    ]),
  ]);
  const after = stateOf([
    listWith([
      { id: 1, title: "first", done: true },
      { id: 2, title: "second", done: true },
      { id: 3, title: "third", done: false, deps: ["Work:2"] },
    ]),
  ]);
  const event = deriveEvents([at(before, "t0"), at(after, "t1")], 16)[0]!;
  assert.deepStrictEqual(event.items, [
    { id: 1, text: "first", done: true, deps: [] },
    { id: 2, text: "second", done: true, deps: [] },
    { id: 3, text: "third", done: false, deps: ["Work:2"] },
  ]);
});

it("numbers events in time order", () => {
  const open = (done: readonly number[]): TrackerState =>
    stateOf([
      listWith([
        { id: 1, title: "a", done: done.includes(1) },
        { id: 2, title: "b", done: done.includes(2) },
      ]),
    ]);
  const events = deriveEvents(
    [at(open([]), "t0"), at(open([1]), "t1"), at(open([1, 2]), "t2")],
    16,
  );
  assert.deepStrictEqual(
    EffectArray.map(events, (event) => [event.index, event.at]),
    [
      [0, "t1"],
      [1, "t2"],
    ],
  );
});

it("carries the item groups, the list marker and strict, the chunk and the batch refs", () => {
  const before = stateOf([
    listWith([
      { id: 1, title: "root", done: false },
      { id: 2, title: "next", done: false, deps: ["Work:1"] },
      { id: 3, title: "fused", done: false, groups: ["Work:2"] },
    ]),
  ]);
  const after = stateOf([
    listWith([
      { id: 1, title: "root", done: true },
      { id: 2, title: "next", done: false, deps: ["Work:1"] },
      { id: 3, title: "fused", done: false, groups: ["Work:2"] },
    ]),
  ]);
  const list = after.lists[0]!;
  const marked = TrackerState.make({
    lists: [
      TodoList.make({
        id: list.id,
        name: list.name,
        markerId: 2,
        strict: true,
        items: list.items,
        nextItemId: list.nextItemId,
      }),
    ],
    activeListId: 1,
    nextListId: 2,
  });
  const event = deriveEvents([at(before, "t0"), at(marked, "t1")], 16)[0]!;

  assert.deepStrictEqual(event.items[2]!.groups, ["Work:2"]);
  assert.strictEqual(event.markerId, 2);
  assert.strictEqual(event.strict, true);
  assert.strictEqual(event.marker, "Work:2");
  assert.deepStrictEqual(event.justCompleted, ["Work:1"]);
  assert.deepStrictEqual(event.chunk?.members, ["Work:2", "Work:3"]);
  assert.strictEqual(event.chunk?.remaining, 2);
  assert.strictEqual(event.chunk?.ordinal, 1);
});

it("records the boundary gate outcome the decision named, any of the five kinds", () => {
  const before = stateOf([listWith([{ id: 1, title: "root", done: false }])]);
  const after = stateOf([listWith([{ id: 1, title: "root", done: true }])]);
  const kinds: readonly BoundaryKind[] = [
    "floor-veto",
    "mid-component",
    "proven",
    "unproven",
    "truncated",
  ];
  for (const kind of kinds) {
    const [event] = deriveEvents([at(before, "t0"), at(after, "t1")], 16, () => kind);
    assert.strictEqual(event!.boundary, kind);
  }
  // No record names an outcome: the event carries none, so nothing is guessed.
  const [bare] = deriveEvents([at(before, "t0"), at(after, "t1")], 16);
  assert.strictEqual(bare!.boundary, undefined);
});

const decision = (line: number, record: Partial<DecisionRecord>): TimedDecision => ({
  line,
  record: { references: [], products: [], ...record },
});

it("takes the event's boundary from a record that names no candidate", () => {
  // A proven record carries no rule row and no candidate reference, so a join
  // that needs either would never see it.
  const decisions = [
    decision(3, { boundary: "proven", step: "component-boundary" }),
    decision(9, { boundary: "truncated", step: "component-boundary" }),
  ];
  assert.strictEqual(Option.getOrThrow(boundaryAfter(decisions, 0, "Work:2")), "proven");
});

it("skips a record that names a different candidate", () => {
  const decisions = [
    decision(1, { candidateRef: "Work:9", boundary: "mid-component" }),
    decision(2, { candidateRef: "Work:2", boundary: "unproven" }),
  ];
  assert.strictEqual(Option.getOrThrow(boundaryAfter(decisions, 0, "Work:2")), "unproven");
});

it("ignores a record at or before the snapshot line", () => {
  const decisions = [decision(2, { boundary: "floor-veto" }), decision(3, { boundary: "proven" })];
  assert.strictEqual(Option.getOrThrow(boundaryAfter(decisions, 2, "Work:2")), "proven");
  assert.isTrue(
    Option.isNone(boundaryAfter([decision(2, { boundary: "floor-veto" })], 2, "Work:2")),
  );
});

it("asks the boundary lookup for the snapshot index and the event's head ref", () => {
  const before = stateOf([
    listWith([
      { id: 1, title: "root", done: false },
      { id: 2, title: "next", done: false },
    ]),
  ]);
  const after = stateOf([
    listWith([
      { id: 1, title: "root", done: true },
      { id: 2, title: "next", done: false },
    ]),
  ]);
  const seen: Array<readonly [number, string | undefined]> = [];
  deriveEvents([at(before, "t0"), at(after, "t1")], 16, (index, head) => {
    seen.push([index, head]);
    return undefined;
  });
  assert.deepStrictEqual(seen, [[1, "Work:2"]]);
});
