import {
  Array as EffectArray,
  Context,
  Effect,
  Layer,
  Match,
  Ref,
  Result,
  Schema,
  String as EffectString,
  Option,
  Order,
} from "effect";
import { at } from "./at.ts";
import {
  blockersOf,
  canonicalRefs,
  cyclePath,
  dependentsOf,
  displayRef,
  formatItemId,
  formatItemRef,
  isBareItemId,
  parseItemRef,
} from "./deps.ts";
import {
  completionRefusal,
  markerClearRefusal,
  markerMoveRefusal,
  type RefusalFacts,
} from "./marker.ts";
import { buildView } from "./view.ts";
import {
  TodoItem,
  TodoList,
  TrackerState,
  emptyState,
  type DeclaredProduct,
  type DeclaredReference,
} from "./domain.ts";

// --------------------------------------------------------------------------
// Errors
// --------------------------------------------------------------------------

const Reason = Schema.Union([
  Schema.Literal("ListNotFound"),
  Schema.Literal("ItemNotFound"),
  Schema.Literal("EmptyText"),
  Schema.Literal("DuplicateListName"),
  Schema.Literal("DependencyNotFound"),
  Schema.Literal("CrossListDependency"),
  Schema.Literal("DependencyCycle"),
  Schema.Literal("ItemBlocked"),
  Schema.Literal("ItemDependedOn"),
  /** Strict refuses work outside the active group. */
  Schema.Literal("StrictBoundary"),
]);

export type TrackerErrorReason = typeof Reason.Type;

export class TrackerError extends Schema.TaggedError<
  TrackerError,
  { readonly brand: unique symbol }
>()("TrackerError", {
  reason: Reason,
  message: Schema.String,
  listId: Schema.optional(Schema.Int),
  itemId: Schema.optional(Schema.String),
}) {}

/**
 * Not-found messages name the available ids so the caller (the LLM) can
 * retry without an extra round trip. Empty lists produce a "no lists / no
 * items" hint instead. Ids are bare (`#2`); the list name is named once.
 */
const listNotFoundMessage = (s: TrackerState, listId: number): string => {
  const available = EffectArray.join(
    EffectArray.map(s.lists, (list) => formatItemId(list.id)),
    ", ",
  );
  return available === ""
    ? `List ${formatItemId(listId)} is not in the tracker. Create a list first.`
    : `List ${formatItemId(listId)} is not in the tracker. Available lists: ${available}.`;
};

/** Why an item id did not resolve. */
type ResolveFailure =
  | { readonly kind: "malformed" }
  /** A bare id arrived with no list to resolve it against. */
  | { readonly kind: "needsList"; readonly ref: string }
  /** A bare id named a list id that does not exist. */
  | { readonly kind: "noListById"; readonly listId: number }
  | { readonly kind: "noList"; readonly listName: string }
  | { readonly kind: "noItem"; readonly list: TodoList };

/** The item an id resolved to, and where it sits. */
interface ResolvedItem {
  readonly list: TodoList;
  readonly item: TodoItem;
  /** 0-based position of the item within its list. */
  readonly index: number;
}

/**
 * Resolve `listName:id` (or a bare `#2` beside `listId`) against the current
 * state. The id is permanent, so a reference keeps pointing at the same item
 * after other items are removed.
 */
const resolveItem = (
  s: TrackerState,
  listId: number | undefined,
  itemId: string,
): Result.Result<ResolvedItem, ResolveFailure> => {
  if (isBareItemId(itemId)) {
    if (listId === undefined) return Result.fail({ kind: "needsList", ref: itemId });
    const list = Option.getOrUndefined(EffectArray.findFirst(s.lists, (l) => l.id === listId));
    if (list === undefined) return Result.fail({ kind: "noListById", listId });
    const id = Number(EffectString.replace(itemId, "#", ""));
    const index = Option.getOrElse(
      EffectArray.findFirstIndex(list.items, (item) => item.id === id),
      () => -1,
    );
    const item = index === -1 ? undefined : list.items[index];
    if (item === undefined) return Result.fail({ kind: "noItem", list });
    return Result.succeed({ list, item, index });
  }
  const parsed = parseItemRef(itemId);
  if (parsed === null) return Result.fail({ kind: "malformed" });
  const list = Option.getOrUndefined(EffectArray.findFirst(s.lists, (l) => l.name === parsed.name));
  if (list === undefined) return Result.fail({ kind: "noList", listName: parsed.name });
  const index = Option.getOrElse(
    EffectArray.findFirstIndex(list.items, (item) => item.id === parsed.id),
    () => -1,
  );
  const item = index === -1 ? undefined : list.items[index];
  if (item === undefined) return Result.fail({ kind: "noItem", list });
  return Result.succeed({ list, item, index });
};

/**
 * Resolve an item id, or build the not-found error naming what the caller
 * (the LLM) can use instead. Not-found messages list the available ids so a
 * stale reference self-corrects on the next attempt.
 */
const resolveItemOrError = (
  s: TrackerState,
  listId: number | undefined,
  itemId: string,
): Result.Result<ResolvedItem, TrackerError> => {
  const resolved = resolveItem(s, listId, itemId);
  if (Result.isSuccess(resolved)) return Result.succeed(resolved.success);
  return Match.value(resolved.failure).pipe(
    Match.discriminators("kind")({
      malformed: () =>
        Result.fail(
          TrackerError.make({
            reason: "ItemNotFound",
            message: `Item id "${itemId}" is not valid. Use #2, or listName:id like Work:2.`,
            itemId,
          }),
        ),
      needsList: (failure) =>
        Result.fail(
          TrackerError.make({
            reason: "ItemNotFound",
            message: `Item ${displayRef(failure.ref)} needs its list. Pass list_id.`,
            itemId,
          }),
        ),
      noListById: (failure) =>
        Result.fail(
          TrackerError.make({
            reason: "ListNotFound",
            message: listNotFoundMessage(s, failure.listId),
            listId: failure.listId,
          }),
        ),
      noList: (failure) => {
        const available = EffectArray.join(
          EffectArray.map(s.lists, (list) => `[${list.id}] ${list.name}`),
          ", ",
        );
        return Result.fail(
          TrackerError.make({
            reason: "ItemNotFound",
            message:
              available === ""
                ? `Item ${displayRef(itemId)} is not in a list, and no lists exist. Create a list first.`
                : `Item ${displayRef(itemId)} is not in a list: no list named "${failure.listName}"; available lists: ${available}.`,
            itemId,
          }),
        );
      },
      noItem: (failure) =>
        Result.fail(
          TrackerError.make({
            reason: "ItemNotFound",
            message: notFoundMessage(itemId, failure.list),
            listId: failure.list.id,
            itemId,
          }),
        ),
    }),
    Match.exhaustive,
  );
};

/** Ids the caller can use instead, formatted as bare `#2`. */
const availableItemIds = (list: TodoList): string =>
  EffectArray.join(
    EffectArray.map(list.items, (item) => formatItemId(item.id)),
    ", ",
  );

/**
 * `#9 is not in list Work. Available: #1, #3.`
 * Shared by the item, list and dependency paths so each names usable ids.
 */
const notFoundMessage = (itemId: string, list: TodoList): string => {
  const available = availableItemIds(list);
  // A bare id needs the list name to parse, and an unparseable ref stays as the
  // user wrote it: the message never invents an id and never drops the `#`.
  const parsed = parseItemRef(itemId, list.name);
  const named = parsed === null ? itemId : formatItemId(parsed.id);
  return available === ""
    ? `${named} is not in list ${list.name}. The list has no items.`
    : `${named} is not in list ${list.name}. Available: ${available}.`;
};

/**
 * The next item id to hand out: the stored counter, raised past the highest id
 * in the list. Never below 1, so a list with an unset counter still hands out
 * a usable id, and a removed id is never reused.
 */
const nextItemIdFor = (items: readonly TodoItem[], counter: number): number =>
  EffectArray.reduce(items, Math.max(counter, 1), (max, item) => Math.max(max, item.id + 1));

/** The id of a stored group partner, or undefined when the ref does not resolve. */
const groupPartnerId = (list: TodoList, ref: string): number | undefined => {
  const parsed = parseItemRef(ref, list.name);
  return parsed === null || parsed.name !== list.name ? undefined : parsed.id;
};

/** A copy of `item` with a replaced group set. */
const withItemGroups = (item: TodoItem, groups: readonly string[]): TodoItem =>
  TodoItem.make({
    id: item.id,
    title: item.title,
    description: item.description,
    refs: item.refs,
    produces: item.produces,
    done: item.done,
    deps: item.deps,
    groups,
  });

/**
 * Replace group sets on several items at once, keeping both endpoints in step.
 *
 * A replacement is a symmetric delete-and-add: every former partner that is
 * not in the new set loses the reverse edge, and every new partner gains it,
 * so clearing either side unfuses the pair and a repeated replacement is a
 * no-op. Edges are stored as `listName:id` on both items, sorted by id.
 */
const withGroups = (
  list: TodoList,
  updates: ReadonlyMap<number, readonly string[]>,
): readonly TodoItem[] => {
  const indexOfId = new Map(EffectArray.map(list.items, (item, index) => [item.id, index]));
  /** Resolve refs to stored indexes, skipping anything that does not resolve. */
  const indexesOf = (refs: readonly string[]): Set<number> =>
    new Set(
      EffectArray.filter(
        EffectArray.map(
          EffectArray.map(refs, (ref) => groupPartnerId(list, ref)),
          (id) => (id === undefined ? undefined : indexOfId.get(id)),
        ),
        (at): at is number => at !== undefined,
      ),
    );
  const partners = EffectArray.map(list.items, (item) => indexesOf(item.groups ?? []));

  for (const [index, groups] of updates) {
    const nextIndexes = indexesOf(groups);
    for (const partner of at(partners, index)) {
      if (!nextIndexes.has(partner)) partners[partner]?.delete(index);
    }
    partners[index] = nextIndexes;
  }

  // Close the relation both ways: every surviving edge appears on both items.
  EffectArray.forEach(partners, (set, index) => {
    for (const partner of set) partners[partner]?.add(index);
  });

  return EffectArray.map(list.items, (item, index) => {
    const ids = EffectArray.sort(
      EffectArray.map([...at(partners, index)], (partner) => at(list.items, partner).id),
      Order.Number,
    );
    return withItemGroups(
      item,
      EffectArray.map(ids, (id) => formatItemRef(list.name, id)),
    );
  });
};

/** A copy of `list` with a replaced item array and a counter above its ids. */
const withItems = (list: TodoList, items: readonly TodoItem[]): TodoList =>
  TodoList.make({
    id: list.id,
    name: list.name,
    markerId: list.markerId,
    strict: list.strict,
    items: [...items],
    nextItemId: nextItemIdFor(items, list.nextItemId),
  });

/** A copy of `list` with a replaced next marker; the items are untouched. */
const withMarker = (list: TodoList, markerId: number | null, strict = list.strict): TodoList =>
  TodoList.make({
    id: list.id,
    name: list.name,
    markerId,
    strict,
    items: list.items,
    nextItemId: list.nextItemId,
  });

/** The `(‹1›: #1, #2)` group description a strict refusal names. */
const groupClause = (facts: RefusalFacts): string =>
  facts.unfinished.length === 0
    ? `‹${facts.ordinal}›`
    : `‹${facts.ordinal}›: ${EffectArray.join(facts.unfinished, ", ")}`;

/** `; joined with #1` when a group edge fuses the active group. */
const mergedClause = (facts: RefusalFacts): string =>
  facts.merged.length === 0 ? "" : `; joined with ${EffectArray.join(facts.merged, ", ")}`;

/**
 * The strict refusal for completing the item at `index`, or null when the list
 * is soft, the item belongs to the active group, or nothing is ready. The view
 * is the list as it stands before the mutation, never a prospective one.
 */
const strictCompletionError = (list: TodoList, index: number): TrackerError | null => {
  if (!list.strict) return null;
  const facts = completionRefusal(buildView(list), index);
  if (facts === null) return null;
  const subject = formatItemId(at(list.items, index).id);
  const finish = facts.unfinished[0];
  return TrackerError.make({
    reason: "StrictBoundary",
    message:
      `${subject} is outside the active group (${groupClause(facts)})${mergedClause(facts)}. ` +
      `${finish === undefined ? "Finish the group first." : `Finish ${finish} first.`}`,
    itemId: subject,
  });
};

/** The strict refusal for moving the marker to `index`, or null. */
const strictMarkerMoveError = (list: TodoList, index: number): TrackerError | null => {
  if (!list.strict) return null;
  const facts = markerMoveRefusal(buildView(list), index);
  if (facts === null) return null;
  return TrackerError.make({
    reason: "StrictBoundary",
    message:
      `Cannot move next to ${formatItemId(at(list.items, index).id)}: it is outside the active ` +
      `group (${groupClause(facts)})${mergedClause(facts)}.`,
  });
};

/** The strict refusal for clearing the marker, or null. */
const strictMarkerClearError = (list: TodoList): TrackerError | null => {
  if (!list.strict) return null;
  const facts = markerClearRefusal(buildView(list));
  if (facts === null) return null;
  return TrackerError.make({
    reason: "StrictBoundary",
    message:
      `Cannot clear next: the tracker would move it out of the active group ` +
      `(${groupClause(facts)})${mergedClause(facts)}.`,
  });
};

/**
 * A copy of the state with the given fields replaced. Every field is named
 * explicitly: spreading a `Schema.Class` instance would drop its prototype, so
 * a later `encode` or `instanceof` check would fail on the copy.
 */
const withState = (
  s: TrackerState,
  change: {
    readonly lists?: readonly TodoList[];
    readonly activeListId?: number | null;
    readonly nextListId?: number;
  },
): TrackerState =>
  TrackerState.make({
    lists: change.lists ?? s.lists,
    activeListId: change.activeListId === undefined ? s.activeListId : change.activeListId,
    nextListId: change.nextListId ?? s.nextListId,
  });

// --------------------------------------------------------------------------
// Store
// --------------------------------------------------------------------------

/**
 * How a caller declares an item to create: the bare title, or an object that
 * also carries a description, the declared references and products, and the
 * ids of the same-list items this one waits for.
 */
export type ItemSpec =
  | string
  | {
      readonly title: string;
      readonly description?: string;
      readonly refs?: readonly DeclaredReference[];
      readonly produces?: readonly DeclaredProduct[];
      readonly deps?: readonly string[];
      readonly groups?: readonly string[];
    };

/** Trim a spec's title and settle its description, declarations, deps and groups. */
const normalizeSpec = (
  spec: ItemSpec,
): {
  readonly title: string;
  readonly description: string;
  readonly refs: readonly DeclaredReference[];
  readonly produces: readonly DeclaredProduct[];
  readonly deps: readonly string[];
  readonly groups: readonly string[];
} => {
  if (typeof spec === "string") {
    return {
      title: EffectString.trim(spec),
      description: "",
      refs: [],
      produces: [],
      deps: [],
      groups: [],
    };
  }
  return {
    title: EffectString.trim(spec.title),
    description: spec.description ?? "",
    refs: spec.refs ?? [],
    produces: spec.produces ?? [],
    deps: spec.deps ?? [],
    groups: spec.groups ?? [],
  };
};

/**
 * The first problem with `deps` for the item at `targetIndex`, or null when
 * every dependency is valid. `list` must already contain the item and its
 * siblings, so a reference to an item created by the same call resolves.
 *
 * Checks run in order: reference shape, same-list rule, existence, a self
 * reference, then whether the resulting graph stays acyclic.
 */
const firstDependencyError = (
  list: TodoList,
  targetIndex: number,
  deps: readonly string[],
): TrackerError | null => {
  const target = list.items[targetIndex];
  for (const ref of deps) {
    const parsed = parseItemRef(ref, list.name);
    if (parsed === null) {
      return TrackerError.make({
        reason: "DependencyNotFound",
        message: `Dependency "${ref}" is not a valid item id. Use #2 or listName:id.`,
      });
    }
    if (parsed.name !== list.name) {
      return TrackerError.make({
        reason: "CrossListDependency",
        message:
          `${formatItemId(parsed.id)} is in list ${parsed.name}, not ${list.name}. ` +
          `Dependencies must be in ${list.name}.`,
      });
    }
    if (!EffectArray.some(list.items, (item) => item.id === parsed.id)) {
      return TrackerError.make({
        reason: "DependencyNotFound",
        message: notFoundMessage(ref, list),
      });
    }
    if (target !== undefined && target.id === parsed.id) {
      return TrackerError.make({
        reason: "DependencyCycle",
        message: `${formatItemId(parsed.id)} cannot depend on itself.`,
      });
    }
  }
  const cycle = cyclePath(list, targetIndex, deps);
  if (cycle === null) return null;
  const where =
    cycle.length === 0
      ? ` involving ${formatItemId(target?.id ?? targetIndex + 1)}`
      : `: ${EffectArray.join(EffectArray.map(cycle, displayRef), " → ")}`;
  return TrackerError.make({
    reason: "DependencyCycle",
    message: `Dependency cycle${where}. Change or clear one of these dependencies.`,
  });
};

/**
 * The first problem with `groups` for the item at `targetIndex`, or null.
 * Mirrors `firstDependencyError`'s order (shape, same-list rule, existence,
 * self reference) without the cycle step: a group edge never orders work, so
 * it cannot close a cycle. The reasons are the dependency reasons because a
 * group partner is validated exactly like a same-list reference.
 */
const firstGroupError = (
  list: TodoList,
  targetIndex: number,
  groups: readonly string[],
): TrackerError | null => {
  const target = list.items[targetIndex];
  for (const ref of groups) {
    const parsed = parseItemRef(ref, list.name);
    if (parsed === null) {
      return TrackerError.make({
        reason: "DependencyNotFound",
        message: `Group partner "${ref}" is not a valid item id. Use #2 or listName:id.`,
      });
    }
    if (parsed.name !== list.name) {
      return TrackerError.make({
        reason: "CrossListDependency",
        message:
          `${formatItemId(parsed.id)} is in list ${parsed.name}, not ${list.name}. ` +
          `Group partners must be in ${list.name}.`,
      });
    }
    if (!EffectArray.some(list.items, (item) => item.id === parsed.id)) {
      return TrackerError.make({
        reason: "DependencyNotFound",
        message: notFoundMessage(ref, list),
      });
    }
    if (target !== undefined && target.id === parsed.id) {
      return TrackerError.make({
        reason: "DependencyCycle",
        message: `${formatItemId(parsed.id)} cannot be its own group partner.`,
      });
    }
  }
  return null;
};

/** The refusal for completing a blocked item, or null when the item is already
 * done or every dependency is done. Completion is gated; reopening is not, so
 * a dependency that is reopened can always be re-closed or dropped.
 */
const blockedError = (list: TodoList, index: number): TrackerError | null => {
  const blockers = blockersOf(list, index);
  if (blockers.length === 0) return null;
  const id = at(list.items, index).id;
  const names = EffectArray.join(EffectArray.map(blockers, displayRef), ", ");
  return TrackerError.make({
    reason: "ItemBlocked",
    message:
      `${formatItemId(id)} is blocked by ${names}. ` +
      `Finish ${names} first, or clear ${formatItemId(id)}'s dependency.`,
    itemId: formatItemId(id),
  });
};

/** The refusal for removing an item that other items depend on, or null. */
const dependedOnError = (list: TodoList, index: number): TrackerError | null => {
  const dependents = dependentsOf(list, index);
  if (dependents.length === 0) return null;
  const id = at(list.items, index).id;
  const names = EffectArray.join(
    EffectArray.map(dependents, (dependent) => formatItemId(at(list.items, dependent).id)),
    ", ",
  );
  return TrackerError.make({
    reason: "ItemDependedOn",
    message:
      `${formatItemId(id)} has dependents: ${names}. ` +
      "Remove or change those dependencies first.",
    itemId: formatItemId(id),
  });
};

/** The fields a `update_items` call may change on the list itself. */
export interface UpdateListPatch {
  /** The next item's same-list `listName:id`; `null` clears the marker. */
  readonly next?: string | null;
  /** Switch strict on or off; omitted leaves the mode as it is. */
  readonly strict?: boolean;
}

/**
 * Resolve a stored-marker reference against the list, or build the refusal.
 * The reference is validated like a dependency: shape, same-list rule, then
 * existence. `null` clears the marker and needs no item.
 */
const markerIdOrError = (
  list: TodoList,
  next: string | null,
): Result.Result<number | null, TrackerError> => {
  if (next === null) return Result.succeed(null);
  const parsed = parseItemRef(next, list.name);
  if (parsed === null) {
    return Result.fail(
      TrackerError.make({
        reason: "ItemNotFound",
        message: `Item "${next}" is not a valid item id. Use #2 or listName:id.`,
        listId: list.id,
        itemId: next,
      }),
    );
  }
  if (parsed.name !== list.name) {
    return Result.fail(
      TrackerError.make({
        reason: "ItemNotFound",
        message: `Item "${next}" is in another list. Next must be in "${list.name}".`,
        listId: list.id,
        itemId: next,
      }),
    );
  }
  if (!EffectArray.some(list.items, (item) => item.id === parsed.id)) {
    return Result.fail(
      TrackerError.make({
        reason: "ItemNotFound",
        message: notFoundMessage(next, list),
        listId: list.id,
        itemId: next,
      }),
    );
  }
  return Result.succeed(parsed.id);
};

export interface UpdateItemPatch {
  readonly title?: string;
  readonly description?: string;
  /** Replacement declaration list; `[]` clears it. */
  readonly refs?: readonly DeclaredReference[];
  /** Replacement product list; `[]` clears it. */
  readonly produces?: readonly DeclaredProduct[];
  readonly done?: boolean;
  /** Replacement dependency set (same-list `listName:id` refs); `[]` clears it. */
  readonly deps?: readonly string[];
  /** Replacement group partners; `[]` clears it and unfuses both sides. */
  readonly groups?: readonly string[];
}

/**
 * An `UpdateItemPatch` that targets an item by id within a single list
 * (mirrors `add_items`'s `list_id + items` shape: the list is factored out,
 * the patches name their item).
 */
export interface UpdateItemInListPatch extends UpdateItemPatch {
  /** The item's `listName:id` reference, e.g. "Work:2". */
  readonly itemId: string;
}

/** Options for `createList`: activation behavior and initial items. */
export interface CreateListOptions {
  /** Make the new list the active list (defaults to true). */
  readonly activate?: boolean;
  /** Initial items, added when the list is created (atomic with the list). */
  readonly initialItems?: readonly ItemSpec[];
}

export class TrackerStore extends Context.Service<
  TrackerStore,
  {
    readonly state: Effect.Effect<TrackerState>;
    readonly reset: (state: TrackerState) => Effect.Effect<void>;
    readonly createList: (
      name: string,
      options?: CreateListOptions,
    ) => Effect.Effect<TodoList, TrackerError>;
    readonly deleteList: (listId: number) => Effect.Effect<void, TrackerError>;
    readonly setActiveList: (listId: number | null) => Effect.Effect<void, TrackerError>;
    readonly addItem: (
      listId: number,
      spec: ItemSpec,
      deps?: readonly string[],
    ) => Effect.Effect<TodoItem, TrackerError>;
    readonly addItems: (
      listId: number,
      specs: readonly ItemSpec[],
    ) => Effect.Effect<TodoItem[], TrackerError>;
    readonly updateItem: (
      listId: number | undefined,
      itemId: string,
      patch: UpdateItemPatch,
    ) => Effect.Effect<TodoItem, TrackerError>;
    readonly updateItems: (
      listId: number,
      patches: readonly UpdateItemInListPatch[],
      listPatch?: UpdateListPatch,
    ) => Effect.Effect<TodoItem[], TrackerError>;
    readonly removeItem: (
      listId: number | undefined,
      itemId: string,
    ) => Effect.Effect<void, TrackerError>;
  }
>()("@ftrdotdev/pi-tracker/core/store/TrackerStore") {
  static readonly layer: Layer.Layer<TrackerStore> = Layer.effect(
    TrackerStore,
    Effect.gen(function* () {
      const ref = yield* Ref.make(emptyState());

      /**
       * Atomic read-modify-write. The callback validates against the current
       * state and either fails with `Result.fail` (state untouched) or
       * succeeds with `Result.succeed(result)` plus the next state.
       */
      const mutate = <A>(
        f: (s: TrackerState) => readonly [Result.Result<A, TrackerError>, TrackerState],
      ): Effect.Effect<A, TrackerError> =>
        Ref.modify(ref, f).pipe(Effect.flatMap(Effect.fromResult));

      const state: Effect.Effect<TrackerState> = Ref.get(ref);

      const reset = Effect.fn("TrackerStore.reset")(function* (state: TrackerState) {
        yield* Ref.set(ref, state);
      });

      const createList = Effect.fn("TrackerStore.createList")(function* (
        name: string,
        options: CreateListOptions = {},
      ) {
        const trimmed = EffectString.trim(name);
        if (trimmed === "") {
          return yield* TrackerError.make({
            reason: "EmptyText",
            message: "List name must not be empty.",
          });
        }
        const initialSpecs = EffectArray.map(options.initialItems ?? [], normalizeSpec);
        if (EffectArray.some(initialSpecs, (spec) => spec.title === "")) {
          return yield* TrackerError.make({
            reason: "EmptyText",
            message: "Item title must not be empty.",
          });
        }
        const activate = options.activate ?? true;
        return yield* mutate(
          (s): readonly [Result.Result<TodoList, TrackerError>, TrackerState] => {
            if (EffectArray.some(s.lists, (list) => list.name === trimmed)) {
              return [
                Result.fail(
                  TrackerError.make({
                    reason: "DuplicateListName",
                    message: `List "${trimmed}" already exists. Pick another name.`,
                  }),
                ),
                s,
              ];
            }
            const items = EffectArray.map(initialSpecs, (spec, index) =>
              TodoItem.make({
                id: index + 1,
                title: spec.title,
                description: spec.description,
                refs: [...spec.refs],
                produces: [...spec.produces],
                done: false,
                deps: canonicalRefs(spec.deps, trimmed),
                groups: [],
              }),
            );
            const list = TodoList.make({
              id: s.nextListId,
              name: trimmed,
              items,
              nextItemId: items.length + 1,
            });
            // Validate dependencies and group partners against the new list
            // itself, so an initial item may name a sibling from the same call.
            for (const [index, item] of items.entries()) {
              const dependency = firstDependencyError(list, index, item.deps);
              if (dependency !== null) return [Result.fail(dependency), s];
              const group = firstGroupError(list, index, at(initialSpecs, index).groups);
              if (group !== null) return [Result.fail(group), s];
            }
            const grouped = withItems(
              list,
              withGroups(
                list,
                new Map(EffectArray.map(initialSpecs, (spec, index) => [index, spec.groups])),
              ),
            );
            return [
              Result.succeed(grouped),
              withState(s, {
                lists: [...s.lists, grouped],
                // The new list becomes the active list by default (the widget
                // switches to it); pass activate: false to keep the current
                // active list (or stay without one).
                activeListId: activate ? grouped.id : s.activeListId,
                nextListId: s.nextListId + 1,
              }),
            ];
          },
        );
      });

      const deleteList = Effect.fn("TrackerStore.deleteList")(function* (listId: number) {
        return yield* mutate((s): readonly [Result.Result<void, TrackerError>, TrackerState] => {
          if (!EffectArray.some(s.lists, (list) => list.id === listId)) {
            return [
              Result.fail(
                TrackerError.make({
                  reason: "ListNotFound",
                  message: listNotFoundMessage(s, listId),
                  listId,
                }),
              ),
              s,
            ];
          }
          const lists = EffectArray.filter(s.lists, (list) => list.id !== listId);
          const activeListId = s.activeListId === listId ? null : s.activeListId;
          return [Result.succeed(undefined), withState(s, { lists, activeListId })];
        });
      });

      const setActiveList = Effect.fn("TrackerStore.setActiveList")(function* (
        listId: number | null,
      ) {
        return yield* mutate((s): readonly [Result.Result<void, TrackerError>, TrackerState] => {
          if (listId === null) {
            return [Result.succeed(undefined), withState(s, { activeListId: null })];
          }
          if (!EffectArray.some(s.lists, (list) => list.id === listId)) {
            return [
              Result.fail(
                TrackerError.make({
                  reason: "ListNotFound",
                  message: listNotFoundMessage(s, listId),
                  listId,
                }),
              ),
              s,
            ];
          }
          return [Result.succeed(undefined), withState(s, { activeListId: listId })];
        });
      });

      /**
       * Append items to a list, assigning ids from the list counter. Accepts a
       * bare title or item objects `{title, description?, refs?, produces?,
       * deps?}`; a dependency may name an item created by this same call.
       */
      const addItems = Effect.fn("TrackerStore.addItems")(function* (
        listId: number,
        items: readonly ItemSpec[],
      ) {
        const specs = EffectArray.map(items, normalizeSpec);
        if (EffectArray.some(specs, (spec) => spec.title === "")) {
          return yield* TrackerError.make({
            reason: "EmptyText",
            message: "Item title must not be empty.",
          });
        }
        return yield* mutate(
          (s): readonly [Result.Result<TodoItem[], TrackerError>, TrackerState] => {
            const list = Option.getOrUndefined(
              EffectArray.findFirst(s.lists, (l) => l.id === listId),
            );
            if (list === undefined) {
              return [
                Result.fail(
                  TrackerError.make({
                    reason: "ListNotFound",
                    message: listNotFoundMessage(s, listId),
                    listId,
                  }),
                ),
                s,
              ];
            }
            let nextId = nextItemIdFor(list.items, list.nextItemId);
            const added = EffectArray.map(specs, (spec) => {
              const item = TodoItem.make({
                id: nextId,
                title: spec.title,
                description: spec.description,
                refs: [...spec.refs],
                produces: [...spec.produces],
                done: false,
                deps: canonicalRefs(spec.deps, list.name),
                groups: [],
              });
              nextId += 1;
              return item;
            });
            const nextList = withItems(list, [...list.items, ...added]);
            // Validate against the post-insertion list, so a dependency or a
            // group partner may name a sibling created by this same call.
            for (const [offset, item] of added.entries()) {
              const position = list.items.length + offset;
              const dependency = firstDependencyError(nextList, position, item.deps);
              if (dependency !== null) return [Result.fail(dependency), s];
              const group = firstGroupError(nextList, position, at(specs, offset).groups);
              if (group !== null) return [Result.fail(group), s];
            }
            const grouped = withItems(
              nextList,
              withGroups(
                nextList,
                new Map(
                  EffectArray.map(specs, (spec, offset) => [
                    list.items.length + offset,
                    spec.groups,
                  ]),
                ),
              ),
            );
            const addedAfterGroups = grouped.items.slice(list.items.length);
            const lists = EffectArray.map(s.lists, (l) => (l.id === listId ? grouped : l));
            return [Result.succeed(addedAfterGroups), withState(s, { lists })];
          },
        );
      });

      const addItem = Effect.fn("TrackerStore.addItem")(function* (
        listId: number,
        spec: ItemSpec,
        deps: readonly string[] = [],
      ) {
        const resolved: ItemSpec = typeof spec === "string" ? { title: spec, deps } : spec;
        const added = yield* addItems(listId, [resolved]);
        // One spec in, one item out: the pair comes from one walk.
        return at(added, 0);
      });

      const updateItem = Effect.fn("TrackerStore.updateItem")(function* (
        listId: number | undefined,
        itemId: string,
        patch: UpdateItemPatch,
      ) {
        const trimmed = patch.title === undefined ? undefined : EffectString.trim(patch.title);
        if (patch.title !== undefined && trimmed === "") {
          return yield* TrackerError.make({
            reason: "EmptyText",
            message: "Item title must not be empty.",
          });
        }
        return yield* mutate(
          (s): readonly [Result.Result<TodoItem, TrackerError>, TrackerState] => {
            const resolved = resolveItemOrError(s, listId, itemId);
            if (Result.isFailure(resolved)) {
              return [Result.fail(resolved.failure), s];
            }
            const { list, item, index } = resolved.success;
            // Completion is gated on the list as it stands: an item may only be
            // completed once its dependencies are done. Reopening and text or
            // dependency edits stay open, so a blocked item can be repaired.
            if (patch.done ?? false) {
              const blocked = blockedError(list, index);
              if (blocked !== null) return [Result.fail(blocked), s];
              // Strict is judged on the view as it stands before the change,
              // so a completion cannot legalise itself.
              const strict = strictCompletionError(list, index);
              if (strict !== null) return [Result.fail(strict), s];
            }
            if (
              patch.title === undefined &&
              patch.description === undefined &&
              patch.refs === undefined &&
              patch.produces === undefined &&
              patch.done === undefined &&
              patch.deps === undefined &&
              patch.groups === undefined
            ) {
              // No-op patch: return the current item, leave state untouched.
              return [Result.succeed(item), s];
            }
            const next = TodoItem.make({
              id: item.id,
              title: trimmed ?? item.title,
              description: patch.description ?? item.description,
              refs: patch.refs === undefined ? item.refs : [...patch.refs],
              produces: patch.produces === undefined ? item.produces : [...patch.produces],
              done: patch.done ?? item.done,
              deps: patch.deps === undefined ? item.deps : canonicalRefs(patch.deps, list.name),
              groups: item.groups,
            });
            const nextList = withItems(
              list,
              EffectArray.map(list.items, (i) => (i.id === item.id ? next : i)),
            );
            // The replacement set is validated against the list the change
            // produces, so dependencies are checked exactly as they will be
            // stored. The item keeps its position, so the index still holds.
            const error = firstDependencyError(nextList, index, next.deps);
            if (error !== null) return [Result.fail(error), s];
            let finalList = nextList;
            if (patch.groups !== undefined) {
              const groupError = firstGroupError(nextList, index, patch.groups);
              if (groupError !== null) return [Result.fail(groupError), s];
              finalList = withItems(
                nextList,
                withGroups(nextList, new Map([[index, patch.groups]])),
              );
            }
            const result = at(finalList.items, index);
            const lists = EffectArray.map(s.lists, (l) => (l.id === list.id ? finalList : l));
            return [Result.succeed(result), withState(s, { lists })];
          },
        );
      });

      /**
       * Per-list batched updates, mirroring `addItems(listId, texts)`: the
       * list is named once and each patch targets an item by id within that
       * list. The whole batch fails atomically if the list is missing or any
       * id does not resolve.
       */
      const updateItems = Effect.fn("TrackerStore.updateItems")(function* (
        listId: number,
        patches: readonly UpdateItemInListPatch[],
        listPatch: UpdateListPatch = {},
      ) {
        // Reject empty replacement titles up front so the whole batch fails
        // before touching the state (atomicity).
        for (const patch of patches) {
          if (patch.title !== undefined && EffectString.trim(patch.title) === "") {
            return yield* TrackerError.make({
              reason: "EmptyText",
              message: "Item title must not be empty.",
            });
          }
        }
        return yield* mutate(
          (s): readonly [Result.Result<TodoItem[], TrackerError>, TrackerState] => {
            const list = Option.getOrUndefined(
              EffectArray.findFirst(s.lists, (l) => l.id === listId),
            );
            if (list === undefined) {
              return [
                Result.fail(
                  TrackerError.make({
                    reason: "ListNotFound",
                    message: listNotFoundMessage(s, listId),
                    listId,
                  }),
                ),
                s,
              ];
            }
            // Resolve every target id within this single list; the batch fails
            // atomically if any of them does not resolve. A bare id resolves
            // against the named list; a reference naming another list does not.
            const targets: number[] = [];
            for (const patch of patches) {
              const parsed = parseItemRef(patch.itemId, list.name);
              if (parsed === null) {
                return [
                  Result.fail(
                    TrackerError.make({
                      reason: "ItemNotFound",
                      message: `Item id "${patch.itemId}" is not valid. Use #2, or listName:id like Work:2.`,
                      listId,
                      itemId: patch.itemId,
                    }),
                  ),
                  s,
                ];
              }
              if (parsed.name !== list.name) {
                return [
                  Result.fail(
                    TrackerError.make({
                      reason: "ItemNotFound",
                      message:
                        `${formatItemId(parsed.id)} is in list ${parsed.name}, not ${list.name}. ` +
                        `Use an item from ${list.name}.`,
                      listId,
                      itemId: patch.itemId,
                    }),
                  ),
                  s,
                ];
              }
              const index = Option.getOrElse(
                EffectArray.findFirstIndex(list.items, (item) => item.id === parsed.id),
                () => -1,
              );
              if (index === -1) {
                return [
                  Result.fail(
                    TrackerError.make({
                      reason: "ItemNotFound",
                      message: notFoundMessage(formatItemRef(list.name, parsed.id), list),
                      listId,
                      itemId: patch.itemId,
                    }),
                  ),
                  s,
                ];
              }
              targets.push(index);
            }
            // A list-scoped change is validated against the list as it stands,
            // exactly like an item reference, and applied in the same
            // read-modify-write as the item patches, so one call cannot leave
            // half of its change behind.
            let markerId = list.markerId;
            if (listPatch.next !== undefined) {
              const marker = markerIdOrError(list, listPatch.next);
              if (Result.isFailure(marker)) return [Result.fail(marker.failure), s];
              markerId = marker.success;
            }
            // Later patches win for duplicate ids, which falls out of
            // applying them in order below.
            //
            // The patches are applied in order, each validated against the list
            // the earlier patches produced. A batch therefore behaves like the
            // same calls in sequence: one call can complete a chain, and a
            // completion that is out of order is still refused.
            let items = [...list.items];
            const groupUpdates = new Map<number, readonly string[]>();
            for (const [index, patch] of patches.entries()) {
              const target = at(targets, index);
              if (patch.done ?? false) {
                const blocked = blockedError(withItems(list, items), target);
                if (blocked !== null) return [Result.fail(blocked), s];
              }
              const current = at(items, target);
              items = EffectArray.map(items, (item, at) =>
                at === target
                  ? TodoItem.make({
                      id: current.id,
                      title:
                        patch.title === undefined ? current.title : EffectString.trim(patch.title),
                      description: patch.description ?? current.description,
                      refs: patch.refs === undefined ? current.refs : [...patch.refs],
                      produces:
                        patch.produces === undefined ? current.produces : [...patch.produces],
                      done: patch.done ?? current.done,
                      deps:
                        patch.deps === undefined
                          ? current.deps
                          : canonicalRefs(patch.deps, list.name),
                      groups: current.groups,
                    })
                  : item,
              );
              // Validate this patch's dependency set against the list it
              // produces, so a cycle is refused at the patch that closes it.
              if (patch.deps !== undefined) {
                const worked = withItems(list, items);
                const error = firstDependencyError(worked, target, at(items, target).deps);
                if (error !== null) return [Result.fail(error), s];
              }
              if (patch.groups !== undefined) {
                const worked = withItems(list, items);
                const error = firstGroupError(worked, target, patch.groups);
                if (error !== null) return [Result.fail(error), s];
                groupUpdates.set(target, patch.groups);
              }
            }
            // Group replacements go in together, so a call that clears one
            // side and sets the other ends with both endpoints in step.
            const grouped =
              groupUpdates.size === 0 ? items : withGroups(withItems(list, items), groupUpdates);
            // Strict runs last, on the view as it stands before the batch: a
            // completion cannot move the marker out of the way and legalise a
            // later patch, and the whole batch fails atomically. Dependency
            // blocking already had its turn above and keeps priority.
            if (list.strict) {
              for (const [index, patch] of patches.entries()) {
                if (!(patch.done ?? false)) continue;
                const strict = strictCompletionError(list, at(targets, index));
                if (strict !== null) return [Result.fail(strict), s];
              }
              if (listPatch.next === null) {
                const strict = strictMarkerClearError(list);
                if (strict !== null) return [Result.fail(strict), s];
              } else if (listPatch.next !== undefined) {
                const parsed = parseItemRef(listPatch.next, list.name);
                const index =
                  parsed === null
                    ? -1
                    : Option.getOrElse(
                        EffectArray.findFirstIndex(list.items, (item) => item.id === parsed.id),
                        () => -1,
                      );
                if (index !== -1) {
                  const strict = strictMarkerMoveError(list, index);
                  if (strict !== null) return [Result.fail(strict), s];
                }
              }
            }
            const nextList = withMarker(
              withItems(list, grouped),
              markerId,
              listPatch.strict ?? list.strict,
            );
            const lists = EffectArray.map(s.lists, (l) => (l.id === listId ? nextList : l));
            return [
              // Results in patch order so the caller can map them 1:1. A patch
              // that a later one overwrote reports the later state.
              Result.succeed(EffectArray.map(targets, (index) => at(grouped, index))),
              withState(s, { lists }),
            ];
          },
        );
      });

      /**
       * Remove an item. Its id is never reused and the ids of the items after it
       * do not change, so a reference the caller already holds keeps pointing at
       * the same item. A stale reference still lists every id that does resolve.
       * An item that other items depend on cannot be removed: the dependents
       * would be left dangling.
       */
      const removeItem = Effect.fn("TrackerStore.removeItem")(function* (
        listId: number | undefined,
        itemId: string,
      ) {
        return yield* mutate((s): readonly [Result.Result<void, TrackerError>, TrackerState] => {
          const resolved = resolveItemOrError(s, listId, itemId);
          if (Result.isFailure(resolved)) {
            return [Result.fail(resolved.failure), s];
          }
          const { list, item, index } = resolved.success;
          const dependedOn = dependedOnError(list, index);
          if (dependedOn !== null) return [Result.fail(dependedOn), s];
          const lists = EffectArray.map(s.lists, (l) =>
            l.id === list.id
              ? withItems(
                  l,
                  EffectArray.map(
                    EffectArray.filter(l.items, (i) => i.id !== item.id),
                    // A group edge cannot dangle: the departed item leaves
                    // every partner's set.
                    (i) =>
                      EffectArray.some(i.groups ?? [], (ref) => parseItemRef(ref)?.id === item.id)
                        ? withItemGroups(
                            i,
                            EffectArray.filter(
                              i.groups ?? [],
                              (ref) => parseItemRef(ref)?.id !== item.id,
                            ),
                          )
                        : i,
                  ),
                )
              : l,
          );
          return [Result.succeed(undefined), withState(s, { lists })];
        });
      });

      return TrackerStore.of({
        state,
        reset,
        createList,
        deleteList,
        setActiveList,
        addItem,
        addItems,
        updateItem,
        updateItems,
        removeItem,
      });
    }),
  );
}
