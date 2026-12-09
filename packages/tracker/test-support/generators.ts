import { Array as EffectArray, Arbitrary, Order, Schema } from "effect";
import type { PendingCompletion } from "../src/compaction/completion.ts";
import type { DeclaredReference } from "../src/core/domain.ts";
import { TodoItem, TodoList, TrackerState } from "../src/core/domain.ts";
import { formatItemRef } from "../src/core/deps.ts";

/**
 * Generators for the tracker's property tests.
 *
 * They live outside `src/` because the package ships `src` wholesale, so a
 * co-located generator would publish test-only code and an unstable import.
 *
 * Every generator is built once at module scope: the evaluation loop only draws
 * values, so per-run construction never reaches the suite's time budget.
 */

/**
 * JSON has one number with no sign, so `-0` (which `Schema.Int` admits)
 * serializes to `0`. The codec law compares the encoded form with its own JSON
 * round trip, so the sign is normalized away here: the store never writes `-0`,
 * and keeping it would fail the law for a representational artifact.
 */
const canonical = (value: number): number => (Object.is(value, -0) ? 0 : value);

/**
 * JSON has no `undefined`, so an own key holding one cannot round-trip either.
 * The optional fields on a declared reference can arrive as `span: undefined`
 * from the derived generator; a snapshot the store wrote leaves the key absent,
 * so the key is dropped here.
 */
const canonicalReference = (reference: DeclaredReference): DeclaredReference =>
  reference.kind === "decision"
    ? { kind: "decision", topic: reference.topic }
    : {
        kind: "path",
        path: reference.path,
        ...(reference.symbol === undefined ? {} : { symbol: reference.symbol }),
        ...(reference.span === undefined ? {} : { span: reference.span }),
      };

const canonicalItem = (item: TodoItem): TodoItem =>
  TodoItem.make({
    id: canonical(item.id),
    title: item.title,
    description: item.description,
    refs: EffectArray.map(item.refs, canonicalReference),
    produces: item.produces,
    done: item.done,
    deps: item.deps,
    groups: item.groups,
  });

const canonicalList = (list: TodoList): TodoList =>
  TodoList.make({
    id: canonical(list.id),
    name: list.name,
    nextItemId: canonical(list.nextItemId),
    items: EffectArray.map(list.items, canonicalItem),
  });

/** Any `TrackerState` the domain schema admits, made JSON-faithful. */
export const trackerStateArbitrary: Arbitrary.Arbitrary<TrackerState> = Arbitrary.map(
  Arbitrary.schema(TrackerState),
  (state) =>
    TrackerState.make({
      lists: EffectArray.map(state.lists, canonicalList),
      activeListId: state.activeListId === null ? null : canonical(state.activeListId),
      nextListId: canonical(state.nextListId),
    }),
);

/** A copy of `item` with a replaced id. */
const withItemId = (item: TodoItem, id: number): TodoItem =>
  TodoItem.make({
    id,
    title: item.title,
    description: item.description,
    refs: item.refs,
    produces: item.produces,
    done: item.done,
    deps: item.deps,
  });

/**
 * Constrain one list into the premise `migrateState` is given: counters and ids
 * are non-negative, and at most one item carries the legacy sentinel id `0`.
 *
 * The rewrite is deterministic and rejection-free, and it deliberately leaves
 * duplicates in the domain: a kept non-negative id stays as generated, and a
 * negative id becomes the item's position, which may collide with it.
 */
const constrainList = (list: TodoList): TodoList => {
  let sentinelUsed = false;
  const items = EffectArray.map(list.items, (item, index) => {
    if (item.id < 0) return withItemId(item, index + 1);
    if (item.id > 0) return item;
    if (sentinelUsed) return withItemId(item, index + 1);
    sentinelUsed = true;
    return item;
  });
  return TodoList.make({
    id: Math.max(0, list.id),
    name: list.name,
    nextItemId: Math.max(0, list.nextItemId),
    items,
  });
};

/** A snapshot shaped like one the store could restore, before migration. */
export const migrationStateArbitrary: Arbitrary.Arbitrary<TrackerState> = Arbitrary.map(
  trackerStateArbitrary,
  (state) =>
    TrackerState.make({
      lists: EffectArray.map(state.lists, constrainList),
      activeListId: state.activeListId === null ? null : Math.max(0, state.activeListId),
      nextListId: Math.max(0, state.nextListId),
    }),
);

// --------------------------------------------------------------------------
// References and constructed lists
// --------------------------------------------------------------------------

/**
 * Text over a fixed alphabet, drawn as indices so generation never rejects.
 * The tracker keeps its own helper until a second package needs one.
 */
const textOver = (alphabet: readonly string[], minLength: number, maxLength: number) =>
  Arbitrary.map(
    Arbitrary.array(
      Arbitrary.schema(
        Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: alphabet.length - 1 })),
      ),
      { minLength, maxLength },
    ),
    (indexes) =>
      EffectArray.join(
        EffectArray.map(indexes, (index) => alphabet[index] ?? ""),
        "",
      ),
  );

/** A list name: non-empty, and it may contain the reference separator. */
const referenceNameArbitrary = textOver(["a", "b", "Z", "0", " ", "-", ":", "界"], 1, 8);

const positiveIdArbitrary = Arbitrary.schema(
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
);

/** A well-formed `listName:id` reference. */
export const referenceArbitrary: Arbitrary.Arbitrary<{ name: string; id: number }> = Arbitrary.all({
  name: referenceNameArbitrary,
  id: positiveIdArbitrary,
});

/** Id texts `parseItemRef` must refuse: zero, negative, padded, fractional, word, empty. */
const refusedIdTextArbitrary = Arbitrary.schema(
  Schema.Literals(["0", "-1", "01", "1.0", "abc", ""]),
);

/** A name plus a non-positive id text, for the refusal law. */
export const refusedReferenceArbitrary: Arbitrary.Arbitrary<{ name: string; idText: string }> =
  Arbitrary.all({ name: referenceNameArbitrary, idText: refusedIdTextArbitrary });

/** One item before it becomes a `TodoItem`. */
interface ItemSpec {
  readonly deps: readonly string[];
  readonly done: boolean;
  readonly groups?: readonly string[];
}

/** A single-list fixture: item ids are the positions 1..n, as the store assigns them. */
const makeList = (name: string, specs: readonly ItemSpec[]): TodoList =>
  TodoList.make({
    id: 1,
    name,
    nextItemId: specs.length + 1,
    items: EffectArray.map(specs, (spec, index) =>
      TodoItem.make({
        id: index + 1,
        title: `item ${index + 1}`,
        done: spec.done,
        deps: spec.deps,
        groups: spec.groups ?? [],
      }),
    ),
  });

const itemCountArbitrary = (minimum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum: 5 })));

/**
 * A shape that lets a dependency point anywhere without risking a cycle: the
 * drawn `keys` fix a required order for every item, and an item may depend only
 * on an item earlier in that order. `masks[i][j]` asks for the edge j -> i.
 */
const acyclicShapeArbitrary = Arbitrary.all({
  count: itemCountArbitrary(2),
  keys: Arbitrary.array(Arbitrary.schema(Schema.Int), { minLength: 5, maxLength: 5 }),
  masks: Arbitrary.array(
    Arbitrary.array(Arbitrary.schema(Schema.Boolean), { minLength: 5, maxLength: 5 }),
    { minLength: 5, maxLength: 5 },
  ),
});

/** The required order, as item indexes: the items sorted by their drawn key. */
const requiredOrder = (keys: readonly number[], count: number): number[] =>
  EffectArray.map(
    EffectArray.map(keys.slice(0, count), (key, index) => ({ key, index })).sort(
      (left, right) => left.key - right.key || left.index - right.index,
    ),
    (entry) => entry.index,
  );

const acyclicSpecs = (
  count: number,
  order: readonly number[],
  masks: readonly (readonly boolean[])[],
  withDeps: boolean,
): ItemSpec[] => {
  const position = new Map(EffectArray.map(order, (item, at) => [item, at]));
  const specs = Array.from({ length: count }, (_, index) => {
    const mask = masks[index];
    const at = position.get(index);
    const deps =
      withDeps && mask !== undefined && at !== undefined
        ? EffectArray.flatMap(mask, (wanted, other) => {
            const otherAt = position.get(other);
            return wanted && other !== index && otherAt !== undefined && otherAt < at
              ? [formatItemRef("Work", other + 1)]
              : [];
          })
        : [];
    return { deps, done: false };
  });
  if (withDeps && EffectArray.every(specs, (spec) => spec.deps.length === 0)) {
    // Keep the law non-vacuous: the last item in the required order depends on
    // the first, which cannot close a cycle.
    const dependent = order.at(-1);
    if (dependent !== undefined) {
      specs[dependent] = { deps: [formatItemRef("Work", (order[0] ?? 0) + 1)], done: false };
    }
  }
  return specs;
};

/** A constructed list whose dependencies can point anywhere and never form a cycle. */
export const acyclicListArbitrary: Arbitrary.Arbitrary<TodoList> = Arbitrary.map(
  acyclicShapeArbitrary,
  ({ count, keys, masks }) =>
    makeList("Work", acyclicSpecs(count, requiredOrder(keys, count), masks, true)),
);

/** The same shape with every dependency removed, for the no-dependency fallback. */
export const unlinkedListArbitrary: Arbitrary.Arbitrary<TodoList> = Arbitrary.map(
  acyclicListArbitrary,
  (list) =>
    makeList(
      list.name,
      EffectArray.map(list.items, (item) => ({ deps: [], done: item.done })),
    ),
);

/** A list where every item depends on the next, closing the loop. */
export const cyclicListArbitrary: Arbitrary.Arbitrary<TodoList> = Arbitrary.map(
  itemCountArbitrary(2),
  (count) =>
    makeList(
      "Work",
      Array.from({ length: count }, (_, index) => ({
        deps: [formatItemRef("Work", ((index + 1) % count) + 1)],
        done: false,
      })),
    ),
);

/**
 * A list whose dependencies may point at any other item, acyclic or not:
 * readiness is a pure read, so a cycle only means nothing ever unblocks.
 * Ids are unique (the position plus one) and every reference resolves.
 */
const graphShapeArbitrary = Arbitrary.all({
  count: itemCountArbitrary(1),
  masks: Arbitrary.array(
    Arbitrary.array(Arbitrary.schema(Schema.Boolean), { minLength: 5, maxLength: 5 }),
    { minLength: 5, maxLength: 5 },
  ),
  done: Arbitrary.array(Arbitrary.schema(Schema.Boolean), { minLength: 5, maxLength: 5 }),
});

interface GraphShape {
  readonly count: number;
  readonly masks: readonly (readonly boolean[])[];
  readonly done: readonly boolean[];
}

const graphSpecs = ({ count, masks, done }: GraphShape): ItemSpec[] =>
  Array.from({ length: count }, (_, index) => ({
    deps: EffectArray.flatMap(masks[index] ?? [], (wanted, other) =>
      wanted && other !== index && other < count ? [formatItemRef("Work", other + 1)] : [],
    ),
    done: done[index] ?? false,
  }));

export const graphListArbitrary: Arbitrary.Arbitrary<TodoList> = Arbitrary.map(
  graphShapeArbitrary,
  (shape) => makeList("Work", graphSpecs(shape)),
);

/**
 * The group partners of every item, as symmetric edges: a drawn mask cell
 * (`index` wants `other`) writes both directions, because a group edge is
 * undirected. At least one pair is always drawn, so a law read over this
 * generator is never vacuous.
 */
const groupPartners = (
  count: number,
  groupMasks: readonly (readonly boolean[])[],
): readonly (readonly number[])[] => {
  const partners = Array.from({ length: count }, () => new Set<number>());
  EffectArray.forEach(groupMasks, (mask, index) => {
    if (index >= count) return;
    EffectArray.forEach(mask, (wanted, other) => {
      if (!wanted || other === index || other >= count) return;
      partners[index]?.add(other);
      partners[other]?.add(index);
    });
  });
  if (count >= 2 && EffectArray.every(partners, (set) => set.size === 0)) {
    partners[0]?.add(1);
    partners[1]?.add(0);
  }
  return EffectArray.map(partners, (set) => EffectArray.sort(Array.from(set), Order.Number));
};

/** A list whose dependencies and group edges may point at any other item. */
export const groupedListArbitrary: Arbitrary.Arbitrary<TodoList> = Arbitrary.map(
  Arbitrary.all({
    shape: graphShapeArbitrary,
    groupMasks: Arbitrary.array(
      Arbitrary.array(Arbitrary.schema(Schema.Boolean), { minLength: 5, maxLength: 5 }),
      { minLength: 5, maxLength: 5 },
    ),
  }),
  ({ shape, groupMasks }) => {
    // Two items at least, so the partner fallback below can always draw a pair.
    const count = Math.max(2, shape.count);
    const partners = groupPartners(count, groupMasks);
    return makeList(
      "Work",
      EffectArray.map(graphSpecs({ ...shape, count }), (spec, index) => ({
        ...spec,
        groups: EffectArray.map(partners[index] ?? [], (other) => formatItemRef("Work", other + 1)),
      })),
    );
  },
);

/** Bounds a settle decision, at least one candidate. */
export const limitArbitrary = Arbitrary.schema(
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 })),
);

/**
 * A list plus a well-formed pending completion over it: every completed id is
 * present and marked done, and the batch is never empty (a settle decision
 * only exists after a completion).
 */
export const pendingCompletionArbitrary: Arbitrary.Arbitrary<PendingCompletion> = Arbitrary.map(
  Arbitrary.all({
    shape: graphShapeArbitrary,
    picks: Arbitrary.array(Arbitrary.schema(Schema.Boolean), { minLength: 5, maxLength: 5 }),
  }),
  ({ shape, picks }) => {
    const specs = graphSpecs(shape);
    if (!EffectArray.some(specs, (spec) => spec.done)) {
      specs[0] = { deps: specs[0]?.deps ?? [], done: true };
    }
    const list = makeList("Work", specs);
    const doneIds = EffectArray.map(
      EffectArray.filter(list.items, (item) => item.done),
      (item) => item.id,
    );
    const picked = EffectArray.filter(doneIds, (_, at) => picks.at(at) ?? false);
    const [firstDone] = doneIds;
    return {
      list,
      completedItemIds: picked.length > 0 ? picked : firstDone === undefined ? [] : [firstDone],
    };
  },
);
