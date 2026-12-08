import { assert, it } from "@effect/vitest";
import { orderedIndexes } from "./deps.ts";
import { TodoItem, TodoList } from "./domain.ts";
import {
  completionRefusal,
  effectiveMarkerOf,
  markerClearRefusal,
  markerMoveRefusal,
} from "./marker.ts";
import { buildView } from "./view.ts";
import { Array as EffectArray } from "effect";

/**
 * A list whose items have ids 1..n in order, the given dependency sets, the
 * given item indexes marked done, and an optional stored marker. Pure input
 * for the marker derivation, which reads no store.
 */
const listWith = (
  deps: ReadonlyArray<readonly string[]>,
  options: {
    readonly done?: readonly number[];
    readonly markerId?: number | null;
    readonly groups?: ReadonlyArray<readonly string[]>;
  } = {},
): TodoList => {
  const done = options.done ?? [];
  return TodoList.make({
    id: 1,
    name: "Work",
    nextItemId: deps.length + 1,
    markerId: options.markerId ?? null,
    items: EffectArray.map(deps, (itemDeps, index) =>
      TodoItem.make({
        id: index + 1,
        title: `item ${index + 1}`,
        done: done.includes(index),
        deps: itemDeps,
        groups: options.groups?.[index] ?? [],
      }),
    ),
  });
};

/** The effective marker of a list, read in its derived order. */
const markerOf = (list: TodoList) => effectiveMarkerOf(list, orderedIndexes(list));

it('the effective marker is the stored choice when it names a present, open, unblocked item, with origin "chosen"', () => {
  const list = listWith([[], [], []], { markerId: 2 });

  const marker = markerOf(list);

  assert.strictEqual(marker?.index, 1);
  assert.strictEqual(marker?.id, 2);
  assert.strictEqual(marker?.ref, "Work:2");
  assert.strictEqual(marker?.origin, "chosen");
});

it("the effective marker advances in derived order when the stored choice is done", () => {
  // Item 2 was chosen and is done; item 3 is the next ready item.
  const list = listWith([[], [], []], { done: [1], markerId: 2 });

  const marker = markerOf(list);

  assert.strictEqual(marker?.id, 3);
  assert.strictEqual(marker?.origin, "advanced");
});

it("the marker advances to the first ready member of the marker item's component, not unrelated ready work", () => {
  // Items 2 and 4 are grouped. Item 4 was chosen and is done; item 2 is ready
  // but comes before item 4 in derived order, so a warp-around scan without
  // components would pick item 1 instead.
  const list = listWith([[], [], [], []], {
    done: [3],
    markerId: 4,
    groups: [[], ["Work:4"], [], ["Work:2"]],
  });

  const marker = markerOf(list);

  assert.strictEqual(marker?.id, 2);
  assert.strictEqual(marker?.origin, "advanced");
});

it("completing an item outside the marker's component leaves a live set marker unchanged", () => {
  // Marker on item 2 (its own component); item 3 completes elsewhere.
  const list = listWith([[], [], []], { done: [2], markerId: 2 });

  const marker = markerOf(list);

  assert.strictEqual(marker?.id, 2);
  assert.strictEqual(marker?.origin, "chosen");
});

it("the marker leaves the marker item's component only when none of its members is ready", () => {
  // Items 2 and 4 are grouped and both done; items 1 and 3 are ready.
  const list = listWith([[], [], [], []], {
    done: [1, 3],
    markerId: 4,
    groups: [[], ["Work:4"], [], ["Work:2"]],
  });

  const marker = markerOf(list);

  assert.strictEqual(marker?.id, 1);
  assert.strictEqual(marker?.origin, "advanced");
});

// --------------------------------------------------------------------------
// Strict refusal facts
// --------------------------------------------------------------------------

it("a completion outside the active component carries the group's unfinished members", () => {
  // Component {1,2} merged by a group edge; the marker is on item 1; item 3
  // is outside it.
  const list = listWith([[], [], []], {
    markerId: 1,
    groups: [[], ["Work:1"], []],
  });
  const view = buildView(list);

  const facts = completionRefusal(view, 2);

  assert.notStrictEqual(facts, null);
  assert.strictEqual(facts?.ordinal, 1);
  assert.deepStrictEqual(facts?.unfinished, ["#1", "#2"]);
  // Only the member that declares the group edge is named as the merge.
  assert.deepStrictEqual(facts?.merged, ["#2"]);
});

it("a completion inside the active component is not refused", () => {
  const list = listWith([[], [], []], { markerId: 1 });

  assert.strictEqual(completionRefusal(buildView(list), 0), null);
});

it("a marker move outside the active component is refused, and inside is not", () => {
  const list = listWith([[], [], []], { markerId: 1 });
  const view = buildView(list);

  assert.notStrictEqual(markerMoveRefusal(view, 2), null);
  assert.strictEqual(markerMoveRefusal(view, 0), null);
});

it("clearing the marker is refused when the derived marker would leave the active group", () => {
  // Components {1} and {2}; the choice is item 2. Without it the derived
  // marker is item 1, in another component.
  const list = listWith([[], []], { markerId: 2 });

  assert.notStrictEqual(markerClearRefusal(buildView(list)), null);

  // A choice that clears back into its own component is not refused.
  const single = listWith([[], [], []], { markerId: 1 });
  assert.strictEqual(markerClearRefusal(buildView(single)), null);
});

it("the effective marker is total while anything is ready and null only when nothing is ready", () => {
  const ready = listWith([[], [], []]);
  assert.notStrictEqual(markerOf(ready), null);
  assert.strictEqual(markerOf(ready)?.origin, "advanced");

  // Every open item waits on the other, so nothing is ready.
  const stuck = listWith([["Work:2"], ["Work:1"]]);
  assert.strictEqual(markerOf(stuck), null);
});

it("the stored choice is kept while it is ready, ahead of earlier ready work", () => {
  // Item 3 is chosen; item 1 is ready too. A live choice is not re-anchored.
  const list = listWith([[], [], []], { markerId: 3 });

  const marker = markerOf(list);

  assert.strictEqual(marker?.id, 3);
  assert.strictEqual(marker?.origin, "chosen");
});

it("a stored marker naming a missing or foreign item reads as absent and advances", () => {
  const list = listWith([[], [], []], { markerId: 9 });

  const marker = markerOf(list);

  assert.strictEqual(marker?.id, 1);
  assert.strictEqual(marker?.origin, "advanced");
});

it("a stored marker naming a blocked item advances to a ready item", () => {
  // Item 1 is chosen but waits on item 2; items 2 and 3 are ready, and item 2
  // comes first in derived order.
  const list = listWith([["Work:2"], [], []], { markerId: 1 });

  const marker = markerOf(list);

  assert.strictEqual(marker?.id, 2);
  assert.strictEqual(marker?.origin, "advanced");
});
