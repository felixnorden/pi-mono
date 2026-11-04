import { assert, it } from "@effect/vitest";
import { PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit";
import { limitArbitrary, pendingCompletionArbitrary } from "../../test-support/generators.ts";
import { readiness } from "../core/deps.ts";
import { selectCandidates, type CompactionCandidate } from "./candidate.ts";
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
  const list = new TodoList({
    id: 1,
    name: "Work",
    items: items.map(
      (item) =>
        new TodoItem({
          id: item.id,
          title: item.title ?? `item ${item.id}`,
          done: item.done,
          deps: [...(item.deps ?? [])],
        }),
    ),
    nextItemId: items.reduce((max, item) => Math.max(max, item.id), 0) + 1,
  });
  return { list, completedItemIds };
};

/** The primary candidate: the first entry, which the pointer names. */
const first = (pending: PendingCompletion, limit = 8): CompactionCandidate => {
  const candidates = selectCandidates(pending, limit);
  assert.isAtLeast(candidates.length, 1);
  return candidates[0]!;
};

it("selectCandidates considers every item in the completed batch", () => {
  const candidate = first(
    completion(
      [
        { id: 1, done: true },
        { id: 2, done: false },
        { id: 3, done: true },
        { id: 4, done: false, deps: ["Work:3"] },
      ],
      [1, 3],
    ),
  );
  assert.strictEqual(candidate.id, 4);
  assert.strictEqual(candidate.class, "dependent-successor");
});

it("selectCandidates carries the completed batch as prior work", () => {
  const candidate = first(
    completion(
      [
        { id: 1, done: true, title: "first" },
        { id: 3, done: true, title: "third" },
        { id: 4, done: false, title: "fourth", deps: ["Work:3"] },
      ],
      [1, 3],
    ),
  );
  assert.deepStrictEqual(candidate.completed, [
    { ref: "Work:1", text: "first" },
    { ref: "Work:3", text: "third" },
  ]);
  assert.strictEqual(candidate.id, 4);
});

it.prop(
  "every judged candidate is ready and not completed",
  { pending: pendingCompletionArbitrary, limit: limitArbitrary },
  ({ pending, limit }) => {
    const view = readiness(pending.list);
    const completed = new Set(pending.completedItemIds);
    for (const candidate of selectCandidates(pending, limit)) {
      const entry = view[pending.list.items.findIndex((item) => item.id === candidate.id)];
      assert.notStrictEqual(entry, undefined);
      assert.strictEqual(entry!.ready, true);
      assert(!completed.has(candidate.id));
    }
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "judged candidates keep stored order with dependent successors before the ready queue",
  { pending: pendingCompletionArbitrary, limit: limitArbitrary },
  ({ pending, limit }) => {
    const candidates = selectCandidates(pending, limit);
    const classes = candidates.map((candidate) => candidate.class);
    const firstQueue = classes.indexOf("ready-queue");
    if (firstQueue !== -1) assert(classes.slice(firstQueue).every((cls) => cls === "ready-queue"));
    const position = new Map(pending.list.items.map((item, index) => [item.id, index]));
    for (const cls of ["dependent-successor", "ready-queue"] as const) {
      const positions = classes.flatMap((candidateClass, at) =>
        candidateClass === cls ? [position.get(candidates[at]!.id)!] : [],
      );
      assert.deepStrictEqual(
        positions,
        positions.toSorted((left, right) => left - right),
      );
    }
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "the judged set never exceeds the limit",
  { pending: pendingCompletionArbitrary, limit: limitArbitrary },
  ({ pending, limit }) => {
    assert(selectCandidates(pending, limit).length <= limit);
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "nothing is judged exactly when no open unblocked item is left",
  { pending: pendingCompletionArbitrary, limit: limitArbitrary },
  ({ pending, limit }) => {
    const readyLeft = readiness(pending.list).some((entry) => entry.ready);
    assert.strictEqual(selectCandidates(pending, limit).length === 0, !readyLeft);
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);
