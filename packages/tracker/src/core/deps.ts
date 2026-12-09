import { Array as EffectArray, Graph, Option, String as EffectString } from "effect";
import { at } from "./at.ts";

/**
 * Dependency logic for tracker items: reference parsing, cycle detection, and
 * readiness.
 *
 * Pure and free of the store and of any Effect runtime, so both the mutation
 * path (the store) and the read path (rendering) can share it.
 */

/** One item as the dependency helpers see it. */
export interface DependencyItem {
  /**
   * Absent in an encoded snapshot whose `id` default has not been applied yet;
   * the live store always sets it, and `restore` migrates older snapshots.
   */
  readonly id?: number | undefined;
  readonly done: boolean;
  readonly deps?: readonly string[] | undefined;
  /** The other edge label: items that share this item's group. */
  readonly groups?: readonly string[] | undefined;
}

/**
 * A list and its items, as the read path sees it. Declared structurally so both
 * the live `TodoList` and the encoded snapshot in tool details fit, and so this
 * module stays free of the domain classes. Generic in the item type so callers
 * keep their own item shape (the domain class, an encoded item, a test stub).
 */
export interface DependencyListView<T extends DependencyItem> {
  readonly name: string;
  readonly items: readonly T[];
}

/** A list of plain items, as the dependency helpers need it. */
export type DependencyList = DependencyListView<DependencyItem>;

/** True when the item declares a group partner, so it is a member of a group. */
export const isGroupMember = (item: { readonly groups?: readonly string[] | undefined }): boolean =>
  (item.groups ?? []).length > 0;

/** True when any item declares a group partner, so the list shows group marks. */
export const hasGroupEdge = (items: readonly DependencyItem[]): boolean =>
  EffectArray.some(items, isGroupMember);

/** A parsed `listName:id` reference. */
export interface ItemRef {
  readonly name: string;
  readonly id: number;
}

/** A bare item id: `2` or `#2`, which needs the list to resolve. */
const BARE_ITEM_ID = /^#?([1-9]\d*)$/;

/** True when `ref` is a bare item id rather than a `listName:id` reference. */
export const isBareItemId = (ref: string): boolean => BARE_ITEM_ID.test(ref);

/**
 * Parse an item reference. `listName:id` always resolves; a bare `#2` or `2`
 * resolves against `listName` when the caller names the list. Returns null for
 * anything that is not a well-formed reference.
 *
 * Splits on the last colon so list names may contain colons; the id must be a
 * positive integer.
 */
export const parseItemRef = (ref: string, listName?: string): ItemRef | null => {
  const bare = BARE_ITEM_ID.exec(ref);
  if (bare !== null) {
    return listName === undefined ? null : { name: listName, id: Number(bare[1]) };
  }
  const colon = Option.getOrElse(EffectString.lastIndexOf(ref, ":"), () => -1);
  if (colon <= 0 || colon === ref.length - 1) return null;
  const idText = EffectString.slice(ref, colon + 1);
  if (!/^[1-9]\d*$/.test(idText)) return null;
  return { name: EffectString.slice(ref, 0, colon), id: Number(idText) };
};

/** Format a reference the way storage keeps it: `listName:id`. */
export const formatItemRef = (listName: string, id: number): string => `${listName}:${id}`;

/** Format an item id the way the output shows it: bare, `#2`. */
export const formatItemId = (id: number): string => `#${id}`;

/**
 * The display form of a reference: `#2` for a stored `listName:id` and for the
 * bare ids `2` and `#2` the user writes, and the text unchanged for an
 * unresolvable blocker such as `?`.
 */
export const displayRef = (ref: string): string => {
  const parsed = parseItemRef(ref);
  if (parsed !== null) return formatItemId(parsed.id);
  return isBareItemId(ref) ? formatItemId(Number(EffectString.replace(ref, "#", ""))) : ref;
};

/**
 * Store references in their canonical `listName:id` form. A bare id resolves
 * against `listName`; anything unparseable is kept, so the validator names it.
 */
export const canonicalRefs = (refs: readonly string[], listName: string): readonly string[] =>
  EffectArray.map(refs, (ref) => {
    const parsed = parseItemRef(ref, listName);
    return parsed === null ? ref : formatItemRef(parsed.name, parsed.id);
  });

/** Resolve a same-list reference to its 0-based index, or undefined. */
export const resolveRef = (list: DependencyList, ref: string): number | undefined => {
  const parsed = parseItemRef(ref, list.name);
  if (parsed === null || parsed.name !== list.name) return undefined;
  const index = Option.getOrElse(
    EffectArray.findFirstIndex(list.items, (item) => item.id === parsed.id),
    () => -1,
  );
  return index === -1 ? undefined : index;
};

/**
 * Candidate edges as `[dependencyIndex, dependentIndex]`, with `deps` standing
 * in for the item at `targetIndex` and every other item keeping its stored
 * deps. References that do not resolve to a same-list item are skipped: they
 * cannot close a cycle, and the store rejects them separately.
 */
const candidateEdges = (
  list: DependencyList,
  targetIndex: number,
  deps: readonly string[],
): Array<readonly [number, number]> => {
  const edges: Array<readonly [number, number]> = [];
  EffectArray.forEach(list.items, (item, dependent) => {
    for (const ref of dependent === targetIndex ? deps : (item.deps ?? [])) {
      const dependency = resolveRef(list, ref);
      if (dependency !== undefined) edges.push([dependency, dependent]);
    }
  });
  return edges;
};

/**
 * Follow the candidate edges depth-first from `targetIndex` and return the
 * first path that comes back to it, as item indexes. Empty when no cycle
 * passes through the target.
 */
const findCyclePath = (
  edges: ReadonlyArray<readonly [number, number]>,
  targetIndex: number,
): readonly number[] => {
  // dependency → its dependents, so a walk follows what each item unblocks.
  const dependents = new Map<number, number[]>();
  for (const [dependency, dependent] of edges) {
    const existing = dependents.get(dependency);
    if (existing === undefined) dependents.set(dependency, [dependent]);
    else existing.push(dependent);
  }

  const path: number[] = [];
  const onPath = new Set<number>();
  const walk = (node: number): boolean => {
    path.push(node);
    onPath.add(node);
    for (const next of dependents.get(node) ?? []) {
      if (next === targetIndex) {
        // The loop is closed; name the target again at the end of the path.
        path.push(next);
        return true;
      }
      if (onPath.has(next)) continue;
      if (walk(next)) return true;
    }
    path.pop();
    onPath.delete(node);
    return false;
  };

  return walk(targetIndex) ? path : [];
};

/**
 * The cycle that giving `deps` to the item at `targetIndex` would close, as
 * display refs that start and end at that item. Null when the candidate set
 * stays acyclic, which is the common case.
 *
 * The decision comes from `Graph.isAcyclic`; the path is then walked so the
 * error can name the items involved. An empty array means a cycle exists in
 * the list but not through the target, which only a hand-edited snapshot can
 * produce.
 */
export const cyclePath = (
  list: DependencyList,
  targetIndex: number,
  deps: readonly string[],
): readonly string[] | null => {
  const edges = candidateEdges(list, targetIndex, deps);
  const graph = Graph.directed<number, string>((mutable) => {
    const nodes = EffectArray.map(list.items, (_, index) => Graph.addNode(mutable, index));
    for (const [dependency, dependent] of edges) {
      const from = nodes[dependency];
      const to = nodes[dependent];
      if (from === undefined || to === undefined) continue;
      Graph.addEdge(mutable, from, to, "dep");
    }
  });
  if (Graph.isAcyclic(graph)) return null;
  return EffectArray.map(findCyclePath(edges, targetIndex), (index) => refAt(list, index));
};

/** The display ref of the item at a stored index; a missing id reads as 0, as before. */
const refAt = (list: DependencyList, index: number): string =>
  formatItemRef(list.name, list.items[index]?.id ?? 0);

/**
 * Display refs of the dependencies of the item at `index` that are not done.
 * Independent of the item's own state, so a done item whose prerequisite was
 * reopened still reports it.
 *
 * An unresolvable dependency counts as unsatisfied and is reported as `?`, so a
 * hand-edited snapshot cannot silently unblock work.
 */
export const unsatisfiedDeps = (list: DependencyList, index: number): readonly string[] => {
  const item = list.items[index];
  if (item === undefined) return [];
  const unsatisfied: string[] = [];
  for (const ref of item.deps ?? []) {
    const dependency = resolveRef(list, ref);
    const target = dependency === undefined ? undefined : list.items[dependency];
    if (target?.done !== true) unsatisfied.push(dependency === undefined ? "?" : ref);
  }
  return unsatisfied;
};

/**
 * What stops the item at `index` from being completed. Empty for a done item:
 * completion is gated only on open work, so re-marking a done item done is
 * never refused. The reading surfaces use `unsatisfiedDeps` when they need the
 * fact for a done row.
 */
export const blockersOf = (list: DependencyList, index: number): readonly string[] =>
  (list.items[index]?.done ?? false) ? [] : unsatisfiedDeps(list, index);

/** Derived readiness of one item. `ready` means "open and unblocked". */
export interface ItemReadiness {
  readonly index: number;
  /** The item's stored id, absent when an old snapshot never assigned one. */
  readonly id: number | undefined;
  readonly ready: boolean;
  /**
   * The not-done dependencies, as display refs, or `?` when unresolvable.
   * Reported for a done item too, so a row whose prerequisite reopened can be
   * marked; `ready` is false whenever the item is done.
   */
  readonly blockers: readonly string[];
}

/**
 * Readiness for every item in list order. Derived on read and never stored, so
 * it cannot go stale next to the items it describes.
 */
export const readiness = (list: DependencyList): readonly ItemReadiness[] =>
  EffectArray.map(list.items, (item, index) => {
    const blockers = unsatisfiedDeps(list, index);
    return { index, id: item.id, ready: !item.done && blockers.length === 0, blockers };
  });

/**
 * Index of the first ready item in list order, or undefined when nothing is
 * ready (every item is done, or every open item is blocked).
 */
export const firstReadyIndex = (list: DependencyList): number | undefined => {
  const index = Option.getOrUndefined(
    EffectArray.findFirstIndex(
      list.items,
      (item, candidate) => !item.done && blockersOf(list, candidate).length === 0,
    ),
  );
  return index === -1 ? undefined : index;
};

/** Indexes of the items that depend on the item at `index`. */
export const dependentsOf = (list: DependencyList, index: number): readonly number[] =>
  EffectArray.flatMap(list.items, (item, dependent) =>
    EffectArray.some(item.deps ?? [], (ref) => resolveRef(list, ref) === index) ? [dependent] : [],
  );

/**
 * The items in derived display order: every dependency before the items that
 * wait for it, in a stable order otherwise.
 *
 * A list without dependencies returns its stored order unchanged, so nothing
 * moves until dependencies exist. A list whose graph is cyclic (only a
 * hand-edited snapshot can produce one) also falls back to the stored order,
 * so rendering never throws and never drops an item.
 */
export const orderedIndexes = <T extends DependencyItem>(
  list: DependencyListView<T>,
): readonly number[] => {
  const stored = EffectArray.map(list.items, (_, index) => index);
  if (!EffectArray.some(list.items, (item) => (item.deps ?? []).length > 0)) return stored;
  const graph = Graph.directed<number, string>((mutable) => {
    const nodes = EffectArray.map(list.items, (_, index) => Graph.addNode(mutable, index));
    EffectArray.forEach(list.items, (item, dependent) => {
      for (const ref of item.deps ?? []) {
        const dependency = resolveRef(list, ref);
        // A self-reference orders nothing; the store rejects it separately.
        const from = dependency === undefined ? undefined : nodes[dependency];
        const to = nodes[dependent];
        if (from === undefined || to === undefined || dependency === dependent) continue;
        Graph.addEdge(mutable, from, to, "dep");
      }
    });
  });
  if (!Graph.isAcyclic(graph)) return stored;
  // Topological rank: 0 for an item with no dependency, one more than its
  // deepest dependency otherwise. Sorting by rank keeps the stored order
  // among items that become ready together.
  const rank = Array.from({ length: list.items.length }, () => 0);
  for (const index of graph.pipe(Graph.topo(), Graph.indices)) {
    for (const ref of list.items[index]?.deps ?? []) {
      const dependency = resolveRef(list, ref);
      if (dependency !== undefined && dependency !== index) {
        rank[index] = Math.max(rank[index] ?? 0, (rank[dependency] ?? 0) + 1);
      }
    }
  }
  // oxlint-disable-next-line effecttsgo/prefer-effect-array -- `effect/Array.sort` takes an `Order`, and this comparator ranks by a domain table
  return stored.toSorted((a, b) => (rank[a] ?? 0) - (rank[b] ?? 0) || a - b);
};

/** The items in derived display order, as the ordering helper's indexes. */
export const orderedItems = <T extends DependencyItem>(list: DependencyListView<T>): readonly T[] =>
  EffectArray.flatMap(orderedIndexes(list), (index) => {
    const item = list.items[index];
    return item === undefined ? [] : [item];
  });

/**
 * The components of a list: the weakly connected pieces of the union of the
 * `dep` and `group` edges. Orientation is ignored, so a dependency joins its
 * two items exactly as a group edge does.
 */
export interface ComponentInfo {
  /** One entry per component, ordered by ordinal; members are stored indexes in derived order. */
  readonly members: readonly (readonly number[])[];
  /** Component ordinal (1-based) of each stored index. */
  readonly byIndex: readonly number[];
  readonly ordinalOf: (index: number) => number;
}

/**
 * Partition the list into components over both edge labels.
 *
 * `Graph.weaklyConnectedComponents` ignores edge orientation (the directed
 * counterpart of `connectedComponents`, which throws on a directed graph).
 * Ordinals are stable: a component is ordered by its earliest member's
 * derived rank, then by that member's stored index, and every member counts,
 * done ones included, so completing work never renumbers a group.
 */
export const componentsOf = (list: DependencyList): ComponentInfo => {
  const ordered = orderedIndexes(list);
  const rank = new Map<number, number>();
  EffectArray.forEach(ordered, (index, position) => rank.set(index, position));

  const graph = Graph.directed<number, string>((mutable) => {
    const nodes = EffectArray.map(list.items, (_, index) => Graph.addNode(mutable, index));
    const link = (a: number, b: number, label: string): void => {
      const first = nodes[a];
      const second = nodes[b];
      if (a === b || first === undefined || second === undefined) return;
      Graph.addEdge(mutable, first, second, label);
      Graph.addEdge(mutable, second, first, label);
    };
    EffectArray.forEach(list.items, (item, dependent) => {
      for (const ref of item.deps ?? []) {
        const dependency = resolveRef(list, ref);
        if (dependency !== undefined) link(dependency, dependent, "dep");
      }
      for (const ref of item.groups ?? []) {
        const partner = resolveRef(list, ref);
        if (partner !== undefined) link(dependent, partner, "group");
      }
    });
  });

  const rankOf = (index: number): number => rank.get(index) ?? 0;
  const firstOf = (component: readonly number[]): number => component[0] ?? 0;
  const components = EffectArray.map(
    Graph.weaklyConnectedComponents(graph),
    // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the comparator is a domain ranking, not an `Order`
    (component) =>
      // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the comparator is a domain ranking, not an `Order`
      EffectArray.map(component, Number).toSorted((a, b) => rankOf(a) - rankOf(b) || a - b),
    // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the comparator is a domain ranking, not an `Order`
  ).toSorted((a, b) => rankOf(firstOf(a)) - rankOf(firstOf(b)) || firstOf(a) - firstOf(b));

  const byIndex = Array.from({ length: list.items.length }, () => 0);
  EffectArray.forEach(components, (component, position) => {
    for (const index of component) byIndex[index] = position + 1;
  });

  return {
    members: components,
    byIndex,
    ordinalOf: (index) => at(byIndex, index),
  };
};
