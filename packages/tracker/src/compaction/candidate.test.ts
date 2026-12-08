import { assert, it } from "@effect/vitest";
import { Array as EffectArray, Option } from "effect";
import { selectSubject } from "./candidate.ts";
import type { PendingCompletion } from "./completion.ts";
import { TodoItem, TodoList } from "../core/domain.ts";

interface ItemSpec {
  readonly id: number;
  readonly done: boolean;
  readonly title?: string;
  readonly deps?: readonly string[];
}

const completion = (
  items: readonly ItemSpec[],
  completedItemIds: readonly number[],
): PendingCompletion => {
  const list = TodoList.make({
    id: 1,
    name: "Work",
    items: EffectArray.map(items, (item) =>
      TodoItem.make({
        id: item.id,
        title: item.title ?? `item ${item.id}`,
        done: item.done,
        deps: [...(item.deps ?? [])],
      }),
    ),
    nextItemId: EffectArray.reduce(items, 0, (max, item) => Math.max(max, item.id)) + 1,
  });
  return { list, completedItemIds };
};

// ---------------------------------------------------------------------------
// The next-chunk subject
// ---------------------------------------------------------------------------

it("the judged unit is the next chunk's remaining members, in derived order, marker first", () => {
  const pending = completion(
    [
      { id: 1, done: true },
      { id: 2, done: false },
      { id: 3, done: false },
      { id: 4, done: false },
    ],
    [1],
  );
  const subject = Option.getOrThrow(
    selectSubject({
      completion: pending,
      refs: ["Work:2", "Work:3", "Work:4"],
      markerRef: "Work:3",
      ordinal: 1,
      cap: 8,
    }),
  );

  assert.deepStrictEqual(
    EffectArray.map(subject.candidates, (candidate) => candidate.id),
    [3, 2, 4],
  );
  assert.deepStrictEqual(subject.chunk.members, ["Work:3", "Work:2", "Work:4"]);
  assert.strictEqual(subject.chunk.remaining, 3);
  assert.strictEqual(subject.chunk.ordinal, 1);
  assert.strictEqual(subject.marker, "Work:3");
});

it("a list with nothing ready has no subject", () => {
  const pending = completion([{ id: 1, done: true }], [1]);
  assert.isTrue(
    Option.isNone(
      selectSubject({
        completion: pending,
        refs: [],
        markerRef: "Work:1",
        ordinal: 1,
        cap: 8,
      }),
    ),
  );
});

it("the subject is bounded by the cap as a remaining-member cap", () => {
  const pending = completion(
    [
      { id: 1, done: true },
      { id: 2, done: false },
      { id: 3, done: false },
      { id: 4, done: false },
      { id: 5, done: false },
    ],
    [1],
  );
  const subject = Option.getOrThrow(
    selectSubject({
      completion: pending,
      refs: ["Work:2", "Work:3", "Work:4", "Work:5"],
      markerRef: "Work:4",
      ordinal: 1,
      cap: 2,
    }),
  );

  assert.deepStrictEqual(subject.chunk.members, ["Work:4", "Work:2"]);
  assert.strictEqual(subject.candidates.length, 2);
  // The count is the chunk's true remaining size, not the capped member list.
  assert.strictEqual(subject.chunk.remaining, 4);
});

it("a judged member is dependent only when reachable from the batch inside the chunk", () => {
  const pending = completion(
    [
      { id: 1, done: true },
      { id: 2, done: false, deps: ["Work:1"] },
      { id: 3, done: false, deps: ["Work:2"] },
      { id: 4, done: false },
    ],
    [1],
  );
  const subject = Option.getOrThrow(
    selectSubject({
      completion: pending,
      refs: ["Work:2", "Work:3", "Work:4"],
      markerRef: "Work:2",
      ordinal: 1,
      cap: 8,
    }),
  );

  const classes = new Map(
    EffectArray.map(subject.candidates, (candidate) => [candidate.id, candidate.class]),
  );
  // Two hops from the completed item, both inside the chunk.
  assert.strictEqual(classes.get(2), "dependent-successor");
  assert.strictEqual(classes.get(3), "dependent-successor");
  // Not reachable: independent work.
  assert.strictEqual(classes.get(4), "ready-queue");
});
