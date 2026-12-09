import { assert, it } from "@effect/vitest";
import { PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit";
import { visibleWidth } from "@earendil-works/pi-tui";
import { Array as EffectArray, Option, String as EffectString } from "effect";
import { groupedListArbitrary } from "../../test-support/generators.ts";
import { at } from "./at.ts";
import { isGroupMember } from "./deps.ts";
import { TodoItem, TodoList } from "./domain.ts";
import { buildView } from "./view.ts";

/**
 * A list whose items have ids 1..n in order and the given dependency sets. The
 * view is pure input for every surface, so the fixture is a plain domain list.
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

/** The ids of a view's ordered items, so an order is easy to assert. */
const idsOf = (items: readonly TodoItem[]): number[] => EffectArray.map(items, (item) => item.id);

it("the view orders items by the declared total tie-break: topological rank, then stored index", () => {
  // Item 2 waits for item 1; item 3 is independent and stays at rank 0.
  const view = buildView(listWith([[], ["Work:1"], []]));

  assert.deepStrictEqual(idsOf(view.ordered), [1, 3, 2]);
});

it("an identical snapshot yields an identical view", () => {
  const list = listWith([[], ["Work:1"], []], { markerId: 2 });

  assert.deepStrictEqual(
    buildView(list),
    buildView(listWith([[], ["Work:1"], []], { markerId: 2 })),
  );
});

it("the view's readiness runs parallel to its ordered items", () => {
  const view = buildView(listWith([[], ["Work:1"], []]));

  // Item 3 is ordered second and is ready; item 2 is ordered last and blocked.
  assert.deepStrictEqual(
    EffectArray.map(view.readinessByIndex, (entry) => [entry.index, entry.ready]),
    [
      [0, true],
      [2, true],
      [1, false],
    ],
  );
  assert.deepStrictEqual(
    EffectArray.map(view.ordered, (item) => item.id),
    EffectArray.map(view.readinessByIndex, (entry) => entry.index + 1),
  );
});

it("the view assigns every item a component and lists members in derived order", () => {
  // Two chains joined by one group edge: one component, members in derived order.
  const list = listWith([[], ["Work:1"], [], ["Work:3"]], {
    groups: [[], ["Work:3"], [], ["Work:2"]],
  });

  const view = buildView(list);

  assert.strictEqual(view.components.length, 1);
  assert.deepStrictEqual(
    // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
    view.components[0]?.members.map((item) => item.id),
    [1, 3, 2, 4],
  );
  assert.strictEqual(view.components[0]?.ordinal, 1);
});

it("the view names the active component and its remaining members", () => {
  // Components: {1,2}, {3,4}, {5}. The marker sits on item 3.
  const list = listWith([[], ["Work:1"], [], ["Work:3"], []], { markerId: 3 });

  const view = buildView(list);

  assert.strictEqual(view.activeComponent?.ordinal, 2);
  assert.deepStrictEqual(
    // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
    view.activeComponent?.members.map((item) => item.id),
    [3, 4],
  );
  assert.deepStrictEqual(
    // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
    view.activeComponent?.remaining.map((item) => item.id),
    [3, 4],
  );
  assert.strictEqual(view.activeComponent?.mergedByGroup, false);
});

it("the active component is null when nothing is ready", () => {
  const list = listWith([[], ["Work:1"], [], ["Work:3"], []], { done: [0, 1, 2, 3, 4] });

  assert.strictEqual(buildView(list).activeComponent, null);
});

it("a component fused by a group edge reports the merge", () => {
  const list = listWith([[], [], []], { groups: [[], ["Work:3"], ["Work:2"]] });

  const component = Option.getOrUndefined(
    EffectArray.findFirst(buildView(list).components, (entry) => entry.members.length > 1),
  );

  assert.strictEqual(component?.mergedByGroup, true);
});

it("a list without a group edge has no gutter", () => {
  const view = buildView(listWith([[], ["Work:1"]], { groups: [[], []] }));

  assert.deepStrictEqual(view.gutter.byIndex, ["", ""]);
  assert.strictEqual(view.gutter.width, 0);
});

it("the gutter opens on the first member and closes on the last", () => {
  const list = listWith([[], [], [], []], {
    groups: [["Work:3"], [], ["Work:1"], []],
  });

  const view = buildView(list);

  // Order is 1, 2, 3, 4: the group {1, 3} is split by item 2.
  assert.deepStrictEqual(view.gutter.byIndex, ["╭1 ", "   ", "╰1 ", "   "]);
  assert.strictEqual(view.gutter.width, 3);
});

it("the gutter keeps its corners when other items sit between the members", () => {
  // Item 2 waits for item 1, so the order is 1, 3, 4, 2 and the group {1, 4}
  // is split by items 3.
  const list = listWith([[], ["Work:1"], [], []], {
    groups: [["Work:4"], [], [], ["Work:1"]],
  });

  const view = buildView(list);

  assert.deepStrictEqual(idsOf(view.ordered), [1, 3, 4, 2]);
  assert.deepStrictEqual(view.gutter.byIndex, ["╭1 ", "   ", "╰1 ", "   "]);
});

it("a done member keeps its bar so a half-finished group stays visible", () => {
  const list = listWith([[], [], []], {
    done: [0],
    groups: [["Work:2"], ["Work:1"], []],
  });

  const view = buildView(list);

  assert.deepStrictEqual(view.gutter.byIndex, ["╭1 ", "╰1 ", "   "]);
});

it("each group opens and closes on its own members", () => {
  const list = listWith([[], [], [], []], {
    groups: [["Work:2"], ["Work:1"], ["Work:4"], ["Work:3"]],
  });

  const view = buildView(list);

  assert.deepStrictEqual(view.gutter.byIndex, ["╭1 ", "╰1 ", "╭2 ", "╰2 "]);
});

it("a single row that is both first and last member opens the bar", () => {
  // A hand-edited snapshot can leave one side of a group edge: item 2 keeps a
  // partner that does not name it back, so the component is only item 2.
  const list = listWith([[], [], []], { groups: [[], ["Work:3"], []] });

  const view = buildView(list);

  assert.deepStrictEqual(view.gutter.byIndex, ["   ", "╭2 ", "   "]);
});

it("pads every label to the widest ordinal, so a two-digit group lines up", () => {
  // Nine singletons then one group: ten components, so the group is ordinal 10.
  const deps = Array.from({ length: 11 }, () => [] as readonly string[]);
  const groups = Array.from({ length: 11 }, () => [] as readonly string[]);
  groups[9] = ["Work:11"];
  groups[10] = ["Work:10"];

  const view = buildView(listWith(deps, { groups }));

  assert.strictEqual(view.gutter.width, 4);
  assert.deepStrictEqual(view.gutter.byIndex.slice(0, 2), ["    ", "    "]);
  assert.deepStrictEqual(view.gutter.byIndex.slice(9), ["╭10 ", "╰10 "]);
});

it.prop(
  "every gutter row is the gutter's width, and each group has one pair of corners",
  { list: groupedListArbitrary },
  ({ list }) => {
    const view = buildView(list);
    const width = view.gutter.width;

    assert.isAbove(width, 0, "the generator always draws one group edge");
    assert.lengthOf(view.gutter.byIndex, view.ordered.length);

    const corners = new Map<number, { open: number; close: number; openedAt: number }>();
    EffectArray.forEach(view.gutter.byIndex, (bar, position) => {
      assert.strictEqual(visibleWidth(bar), width, `row ${position} ${bar}`);
      const item = view.ordered[position];
      const member = item !== undefined && isGroupMember(item);
      // A row outside every group is blank; a member row carries a bar.
      assert.strictEqual(EffectString.trim(bar) === "", !member, `row ${position} ${bar}`);
      if (!member) return;
      const corner = EffectString.slice(bar, 0, 1);
      const ordinal = Number(EffectString.slice(EffectString.trim(bar), 1));
      // The bar names the component the view assigned, not a numbering of its
      // own; the stored index is what `componentByIndex` is keyed by.
      const storedIndex = at(view.readinessByIndex, position).index;
      assert.strictEqual(ordinal, at(view.componentByIndex, storedIndex));
      const entry = corners.get(ordinal) ?? { open: 0, close: 0, openedAt: -1 };
      if (corner === "╭") {
        entry.open += 1;
        entry.openedAt = position;
      }
      if (corner === "╰") {
        entry.close += 1;
        assert.isBelow(entry.openedAt, position, `group ${ordinal} closes after it opens`);
      }
      corners.set(ordinal, entry);
    });
    for (const [ordinal, entry] of corners) {
      assert.strictEqual(entry.open, 1, `group ${ordinal} opens once`);
      assert.strictEqual(entry.close, 1, `group ${ordinal} closes once`);
    }
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);
