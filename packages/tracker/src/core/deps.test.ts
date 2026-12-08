import { assert, it } from "@effect/vitest";
import { jsonText, PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit";
import {
  acyclicListArbitrary,
  cyclicListArbitrary,
  graphListArbitrary,
  refusedReferenceArbitrary,
  referenceArbitrary,
  unlinkedListArbitrary,
} from "../../test-support/generators.ts";
import { TodoItem, TodoList } from "./domain.ts";
import {
  blockersOf,
  componentsOf,
  cyclePath,
  dependentsOf,
  displayRef,
  firstReadyIndex,
  formatItemId,
  formatItemRef,
  orderedIndexes,
  orderedItems,
  parseItemRef,
  readiness,
  resolveRef,
} from "./deps.ts";
import { Array as EffectArray, Option } from "effect";

/**
 * A list whose items have ids 1..n in order, the given dependency sets, and
 * the given item indexes marked done. `deps[i]` are the `listName:id`
 * references of the item at index `i`.
 */
const listWith = (
  deps: ReadonlyArray<readonly string[]>,
  done: readonly number[] = [],
  name = "Work",
): TodoList =>
  TodoList.make({
    id: 1,
    name,
    nextItemId: deps.length + 1,
    items: EffectArray.map(deps, (itemDeps, index) =>
      TodoItem.make({
        id: index + 1,
        title: `item ${index + 1}`,
        done: done.includes(index),
        deps: itemDeps,
      }),
    ),
  });

/** Every item open. */
const listOf = (deps: ReadonlyArray<readonly string[]>, name = "Work"): TodoList =>
  listWith(deps, [], name);

it("parseItemRef returns null for a malformed reference", () => {
  for (const bad of ["Work", "", ":1", "Work:0", "Work:1x", "Work:-1", "Work:"]) {
    assert.strictEqual(parseItemRef(bad), null, `expected ${jsonText(bad)} to be rejected`);
  }
});

it.prop(
  "an item reference round-trips through format and parse, whatever the list name",
  { reference: referenceArbitrary },
  ({ reference }) => {
    assert.deepStrictEqual(parseItemRef(formatItemRef(reference.name, reference.id)), {
      name: reference.name,
      id: reference.id,
    });
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "displayRef names the id in output form, whatever shape the caller wrote",
  { reference: referenceArbitrary },
  ({ reference }) => {
    const stored = formatItemRef(reference.name, reference.id);
    const hashed = formatItemId(reference.id);
    for (const ref of [stored, hashed, String(reference.id)]) {
      assert.strictEqual(displayRef(ref), hashed, ref);
    }
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it("displayRef leaves an unresolvable ref as the caller wrote it", () => {
  assert.strictEqual(displayRef("?"), "?");
  assert.strictEqual(displayRef("not a ref"), "not a ref");
});

it.prop(
  "parseItemRef refuses a reference whose id is not a positive integer",
  { reference: refusedReferenceArbitrary },
  ({ reference }) => {
    assert.strictEqual(parseItemRef(`${reference.name}:${reference.idText}`), null);
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it("cyclePath returns null for a candidate that keeps the graph acyclic", () => {
  // Item 2 depends on item 1, so adding "item 3 depends on item 2" is fine.
  const list = listOf([[], ["Work:1"], []]);

  assert.strictEqual(cyclePath(list, 2, ["Work:2"]), null);
});

it("cyclePath names a direct cycle", () => {
  // Item 1 depends on item 2; making item 2 depend on item 1 closes the loop.
  const list = listOf([["Work:2"], []]);

  const path = cyclePath(list, 1, ["Work:1"]);

  assert.notStrictEqual(path, null);
  assert.include(path ?? [], "Work:1");
  assert.include(path ?? [], "Work:2");
  // The path starts and ends at the item being changed.
  assert.strictEqual(path?.[0], "Work:2");
  assert.strictEqual(path?.[path.length - 1], "Work:2");
});

it("cyclePath names an indirect cycle", () => {
  // 1 depends on 2 and 2 depends on 3; making 3 depend on 1 closes the loop.
  const list = listOf([["Work:2"], ["Work:3"], []]);

  const path = cyclePath(list, 2, ["Work:1"]);

  assert.notStrictEqual(path, null);
  for (const ref of ["Work:1", "Work:2", "Work:3"]) {
    assert.include(path ?? [], ref);
  }
});

it("cyclePath catches a self dependency", () => {
  const list = listOf([[]]);

  assert.deepStrictEqual(cyclePath(list, 0, ["Work:1"]), ["Work:1", "Work:1"]);
});

it("cyclePath ignores a dependency that does not resolve", () => {
  // An unresolvable reference cannot close a cycle; the store rejects it
  // separately with a DependencyNotFound error.
  const list = listOf([[]]);

  assert.strictEqual(cyclePath(list, 0, ["Work:9"]), null);
});

it("cyclePath ignores a dependency naming another list", () => {
  const list = listOf([[]], "Work");

  assert.strictEqual(cyclePath(list, 0, ["Home:1"]), null);
});

// --------------------------------------------------------------------------
// Readiness (derived on read, never stored)
// --------------------------------------------------------------------------

/** The dependency refs of one item whose target is absent or not done. */
const openDeps = (list: TodoList, index: number): readonly string[] =>
  EffectArray.filter(list.items[index]?.deps ?? [], (ref) => {
    const target = resolveRef(list, ref);
    return target === undefined || !(list.items[target]?.done ?? false);
  });

it.prop(
  "readiness marks an item ready exactly when it is open and every dependency is done",
  { list: graphListArbitrary },
  ({ list }) => {
    const entries = readiness(list);
    for (const [index, item] of list.items.entries()) {
      assert.strictEqual(entries[index]!.ready, !item.done && openDeps(list, index).length === 0);
    }
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "readiness reports exactly the open dependencies as blockers",
  { list: graphListArbitrary },
  ({ list }) => {
    const entries = readiness(list);
    for (const index of list.items.keys()) {
      assert.deepStrictEqual(entries[index]!.blockers, openDeps(list, index));
    }
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "blockersOf reports nothing for a done item",
  { list: graphListArbitrary },
  ({ list }) => {
    for (const [index, item] of list.items.entries()) {
      if (item.done) assert.deepStrictEqual(blockersOf(list, index), []);
    }
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "firstReadyIndex is the first ready index, or undefined when nothing is ready",
  { list: graphListArbitrary },
  ({ list }) => {
    const entries = readiness(list);
    const expected = Option.getOrElse(
      EffectArray.findFirstIndex(list.items, (_, index) => entries[index]!.ready),
      () => -1,
    );
    assert.strictEqual(firstReadyIndex(list), expected === -1 ? undefined : expected);
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it("a done item reports the dependencies that are still open", () => {
  // The state a reopen creates: item 2 is done while its prerequisite is open.
  // `ready` is false (the item is not actionable) and `blockers` names the open
  // prerequisite, so the list can mark the row instead of showing a plain done
  // row that hides the state.
  const stale = readiness(listWith([[], ["Work:1"]], [1]));
  assert.strictEqual(stale[1]?.ready, false);
  assert.deepStrictEqual(stale[1]?.blockers, ["Work:1"]);

  // A satisfied done item reports nothing.
  const satisfied = readiness(listWith([[], ["Work:1"]], [0, 1]));
  assert.strictEqual(satisfied[1]?.ready, false);
  assert.deepStrictEqual(satisfied[1]?.blockers, []);
});

it("a dangling reference leaves its dependent blocked", () => {
  const entry = readiness(listWith([[], ["Work:9"]]))[1];

  assert.strictEqual(entry?.ready, false);
  assert.deepStrictEqual(entry?.blockers, ["?"]);
});

it("dependentsOf lists the items that depend on a given item", () => {
  const list = listWith([[], ["Work:1"], ["Work:1", "Work:2"], []]);

  assert.deepStrictEqual(dependentsOf(list, 0), [1, 2]);
  assert.deepStrictEqual(dependentsOf(list, 1), [2]);
  assert.deepStrictEqual(dependentsOf(list, 2), []);
  assert.deepStrictEqual(dependentsOf(list, 3), []);
});

// --------------------------------------------------------------------------
// Derived display order
// --------------------------------------------------------------------------

/** The ids of the given items, so an order is easy to assert. */
const idsOf = (items: readonly { readonly id?: number }[]): number[] =>
  EffectArray.map(items, (item) => item.id ?? 0);

it.prop(
  "orderedItems is a permutation of the stored items that places every dependency first",
  { list: acyclicListArbitrary },
  ({ list }) => {
    const ordered = orderedItems(list);
    const compare = (a: number, b: number): number => a - b;
    // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the comparator is a domain ranking, not an `Order`
    assert.deepStrictEqual(idsOf(ordered).toSorted(compare), idsOf(list.items).toSorted(compare));
    const position = new Map(EffectArray.map(ordered, (item, index) => [item.id, index]));
    for (const item of ordered) {
      for (const ref of item.deps ?? []) {
        const dependency = parseItemRef(ref);
        assert.notStrictEqual(dependency, null);
        assert(position.get(dependency!.id)! < position.get(item.id)!);
      }
    }
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "orderedItems returns the stored order when no item declares a dependency",
  { list: unlinkedListArbitrary },
  ({ list }) => {
    assert.deepStrictEqual(idsOf(orderedItems(list)), idsOf(list.items));
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "orderedItems keeps every item when the graph has a cycle",
  { list: cyclicListArbitrary },
  ({ list }) => {
    const ordered = orderedItems(list);
    assert.strictEqual(ordered.length, list.items.length);
    assert.deepStrictEqual(idsOf(ordered), idsOf(list.items));
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it("orderedItems keeps the stored order among items that are ready together", () => {
  // Item 2 waits for item 1. Item 3 is ready from the start, so it keeps its
  // place ahead of item 2, which only becomes ready once item 1 is emitted.
  const list = listWith([[], ["Work:1"], []]);

  assert.deepStrictEqual(idsOf(orderedItems(list)), [1, 3, 2]);
});

// --------------------------------------------------------------------------
// Components: the union of both edge labels
// --------------------------------------------------------------------------

/**
 * A list whose item `i + 1` has ids `1..n`, dependency set `deps[i]`, group set
 * `groups[i]`, and is done when `i` is in `done`.
 */
const listWithGroups = (
  deps: ReadonlyArray<readonly string[]>,
  groups: ReadonlyArray<readonly string[]> = [],
  done: readonly number[] = [],
): TodoList =>
  TodoList.make({
    id: 1,
    name: "Work",
    nextItemId: deps.length + 1,
    items: EffectArray.map(deps, (itemDeps, index) =>
      TodoItem.make({
        id: index + 1,
        title: `item ${index + 1}`,
        done: done.includes(index),
        deps: itemDeps,
        groups: groups[index] ?? [],
      }),
    ),
  });

it("weakly connected components join items across dep and group edges in both directions", () => {
  // Two chains `1→2` and `3→4`, joined by one group edge on item 2's side.
  const list = listWithGroups([[], ["Work:1"], [], ["Work:3"]], [[], ["Work:3"], [], [""]]);

  const components = componentsOf(list);

  // Members arrive in derived order: 1, 3, 2, 4.
  assert.deepStrictEqual(components.members, [[0, 2, 1, 3]]);
  for (const index of [0, 1, 2, 3]) assert.strictEqual(components.ordinalOf(index), 1);
});

it("a group edge never changes topological order", () => {
  const deps = [[], ["Work:1"], [], ["Work:3"]];
  const plain = listWithGroups(deps);
  const joined = listWithGroups(deps, [[], ["Work:3"], [], ["Work:2"]]);

  assert.deepStrictEqual(orderedIndexes(joined), orderedIndexes(plain));
});

it("a group edge never creates a cycle", () => {
  // A group triangle across two chains: no deps edge closes a cycle, so both
  // the order and the component derivation stay quiet.
  const deps = [[], ["Work:1"], [], ["Work:3"]];
  const list = listWithGroups(deps, [["Work:3"], ["Work:4"], ["Work:1"], ["Work:2"]]);

  assert.doesNotThrow(() => orderedIndexes(list));
  assert.deepStrictEqual(orderedIndexes(list), orderedIndexes(listWithGroups(deps)));
  assert.deepStrictEqual(componentsOf(list).members, [[0, 2, 1, 3]]);
});

it("every component is closed under dep in both directions", () => {
  const list = listWithGroups(
    [[], ["Work:1"], [], ["Work:3"], ["Work:2", "Work:4"]],
    [[], [], ["Work:4"], [], []],
  );

  const components = componentsOf(list);

  for (const [dependent, item] of list.items.entries()) {
    for (const ref of item.deps ?? []) {
      const dependency = resolveRef(list, ref);
      assert.notStrictEqual(dependency, undefined);
      assert.strictEqual(
        components.ordinalOf(dependent),
        components.ordinalOf(dependency!),
        `${ref} → item ${dependent + 1}`,
      );
    }
  }
});

it("a component ordinal does not change when one of its members completes", () => {
  const list = listWithGroups([[], ["Work:1"], [], ["Work:3"]], [[], ["Work:3"], [], ["Work:2"]]);

  const before = componentsOf(list).members;
  // The earliest member of the single component completes.
  const after = componentsOf(
    listWithGroups([[], ["Work:1"], [], ["Work:3"]], [[], ["Work:3"], [], ["Work:2"]], [0]),
  ).members;

  assert.deepStrictEqual(after, before);
});

it("components are ordered by their earliest member's derived rank, then stored index", () => {
  // Item 2 joins item 1; item 4 joins item 3. The first component owns the
  // earliest derived position, so it gets ordinal 1.
  const list = listWithGroups([[], [], [], []], [[], ["Work:1"], [], ["Work:3"]]);

  const components = componentsOf(list);

  assert.deepStrictEqual(components.members, [
    [0, 1],
    [2, 3],
  ]);
  assert.strictEqual(components.ordinalOf(0), 1);
  assert.strictEqual(components.ordinalOf(3), 2);
});
