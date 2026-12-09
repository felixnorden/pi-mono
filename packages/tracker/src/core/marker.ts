/* oxlint-disable effecttsgo/prefer-effect-array -- imports no Effect module, so the Effect-native form is unavailable */
import { at } from "./at.ts";
import {
  componentsOf,
  formatItemId,
  formatItemRef,
  readiness,
  type ComponentInfo,
  type DependencyItem,
  type DependencyListView,
} from "./deps.ts";
import type { TrackerView } from "./view.ts";

/**
 * The next marker: the item the tracker points at.
 *
 * One stored fact per list (the chosen id) and one derived fact (the effective
 * marker plus its origin). Pure and free of the store and of any Effect
 * runtime, so the read path and the mutation path share it.
 */

/** Where the effective marker came from. Rendered as `set` and `auto`. */
export type MarkerOrigin = "chosen" | "advanced";

/** The item the tracker points at, in the derived order. */
export interface EffectiveMarker {
  /** Position of the item in the derived order. */
  readonly index: number;
  readonly id: number;
  /** The item's `listName:id` reference, for the classifier and the record. */
  readonly ref: string;
  readonly origin: MarkerOrigin;
}

/** A list as the marker derivation sees it: items plus the stored choice. */
export interface MarkerListView<T extends DependencyItem> extends DependencyListView<T> {
  readonly markerId?: number | null | undefined;
}

/**
 * The effective marker of a list, deriving the chosen-or-advanced fact.
 *
 * Total while anything is ready: the stored choice is used when it names a
 * present, open, unblocked item. Otherwise the advance anchors on the stored
 * choice: it scans that item's component in derived order from the anchor,
 * wrapping once, and leaves the component only when none of its members is
 * ready. The stored choice is never rewritten, so it survives later mutations
 * and a restore. `null` only when nothing is ready.
 */
/**
 * The first ready derived position at or after `start`, wrapping once. One scan
 * for the effective marker and for the marker a cleared choice would derive, so
 * the two can never disagree.
 */
const firstReadyFrom = (
  length: number,
  start: number,
  isReady: (position: number) => boolean,
  accept: (position: number) => boolean = () => true,
): number | undefined => {
  for (let step = 0; step < length; step += 1) {
    const position = (start + step) % length;
    if (isReady(position) && accept(position)) return position;
  }
  return undefined;
};

export const effectiveMarkerOf = <T extends DependencyItem>(
  list: MarkerListView<T>,
  ordered: readonly number[],
  components: ComponentInfo = componentsOf(list),
): EffectiveMarker | null => {
  const ready = readiness(list);
  /** Build a marker from the item's position in the derived order. */
  const markerAt = (position: number, origin: MarkerOrigin): EffectiveMarker => {
    const storedIndex = ordered[position];
    const id = (storedIndex === undefined ? undefined : list.items[storedIndex]?.id) ?? 0;
    return { index: position, id, ref: formatItemRef(list.name, id), origin };
  };
  const isReadyAt = (position: number): boolean => {
    const storedIndex = ordered[position];
    return storedIndex === undefined ? false : (ready[storedIndex]?.ready ?? false);
  };

  const chosen = list.markerId;
  const anchor =
    chosen === null || chosen === undefined
      ? undefined
      : ordered.findIndex((candidate) => list.items[candidate]?.id === chosen);
  if (anchor !== undefined && anchor !== -1 && isReadyAt(anchor)) {
    return markerAt(anchor, "chosen");
  }

  const start = anchor !== undefined && anchor !== -1 ? anchor : 0;
  const scan = (accept: (position: number) => boolean): number | undefined =>
    firstReadyFrom(ordered.length, start, isReadyAt, accept);

  // The anchor's declared component first; another component only when every
  // member of this one is done or blocked.
  const anchorStored = anchor === undefined || anchor === -1 ? undefined : ordered[anchor];
  const anchorComponent =
    anchorStored === undefined ? undefined : components.ordinalOf(anchorStored);
  if (anchorComponent !== undefined) {
    const inside = scan((position) => {
      const storedIndex = ordered[position];
      return storedIndex !== undefined && components.ordinalOf(storedIndex) === anchorComponent;
    });
    if (inside !== undefined) return markerAt(inside, "advanced");
  }
  const anywhere = scan(() => true);
  return anywhere === undefined ? null : markerAt(anywhere, "advanced");
};

/**
 * What a strict refusal reports: the active group, its unfinished members and
 * the members that a group edge fused into it. Refs are bare (`#2`), the way
 * every rendered string names items.
 */
export interface RefusalFacts {
  readonly ordinal: number;
  /** The active component's not-done members, in derived order. */
  readonly unfinished: readonly string[];
  /** The members that declare a group partner (empty when no group edge). */
  readonly merged: readonly string[];
}

const factsOf = (component: {
  readonly ordinal: number;
  readonly remaining: readonly { readonly id?: number | undefined }[];
  readonly members: readonly {
    readonly id?: number | undefined;
    readonly groups?: readonly string[] | undefined;
  }[];
}): RefusalFacts => ({
  ordinal: component.ordinal,
  unfinished: component.remaining.map((item) => formatItemId(item.id ?? 0)),
  merged: component.members
    .filter((item) => (item.groups ?? []).length > 0)
    .map((item) => formatItemId(item.id ?? 0)),
});

/** The component ordinal of a stored index; every stored index has one. */
const ordinalOfStored = (view: TrackerView, storedIndex: number): number =>
  at(view.componentByIndex, storedIndex);

/**
 * The refusal for targeting an item outside the active group, or null when the
 * item belongs to it (or nothing is ready to protect). Completion and a marker
 * move read the same fact, so they share one predicate. Judged on the view
 * passed in, which must be the view *before* the mutation.
 */
const outsideActiveGroup = (view: TrackerView, targetIndex: number): RefusalFacts | null => {
  const active = view.activeComponent;
  if (active === null) return null;
  return ordinalOfStored(view, targetIndex) === active.ordinal ? null : factsOf(active);
};

/** The refusal for completing an item outside the active group. */
export const completionRefusal = outsideActiveGroup;

/** The refusal for moving the next marker outside the active group. */
export const markerMoveRefusal = outsideActiveGroup;

/**
 * The refusal for clearing the next marker when the marker the tracker would
 * derive without the stored choice lands outside the active group, or null.
 */
export const markerClearRefusal = (view: TrackerView): RefusalFacts | null => {
  const active = view.activeComponent;
  if (active === null) return null;
  // Without a stored choice the marker is the first ready position in derived
  // order, which is the same scan the effective marker runs.
  const position = firstReadyFrom(
    view.readiness.length,
    0,
    (at) => view.readiness[at]?.ready ?? false,
  );
  const row = position === undefined ? undefined : view.readiness[position];
  if (row === undefined) return null;
  const derived = ordinalOfStored(view, row.index);
  return derived === active.ordinal ? null : factsOf(active);
};
