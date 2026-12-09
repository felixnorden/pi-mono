/* oxlint-disable effecttsgo/prefer-effect-array -- imports no Effect module, so the Effect-native form is unavailable */
import {
  componentsOf,
  orderedIndexes,
  readiness,
  type ComponentInfo,
  type DependencyItem,
  type ItemReadiness,
} from "./deps.ts";
import { effectiveMarkerOf, type EffectiveMarker, type MarkerListView } from "./marker.ts";

/**
 * The derived view of a list: one projection that every consumer reads.
 *
 * The order, the readiness, the next marker and the components are computed
 * together, so no surface can disagree with another about which item is
 * current, blocked, or in which group it sits. Pure, like the helpers it
 * composes.
 */

/** One component as the view presents it. */
export interface ComponentView<T extends DependencyItem> {
  /** Stable ordinal (1-based); it does not renumber as members complete. */
  readonly ordinal: number;
  /** The members, in derived order. */
  readonly members: readonly T[];
  /** The members that are not done, in derived order. */
  readonly remaining: readonly T[];
  /** True when a group edge fuses the component. */
  readonly mergedByGroup: boolean;
}

/** One list as the view presents it. */
export interface TrackerView<T extends DependencyItem = DependencyItem> {
  /** The items in derived order. */
  readonly ordered: readonly T[];
  /**
   * Readiness parallel to `ordered`: `readiness[i]` describes `ordered[i]`.
   * Each entry's `index` is the item's position in the stored list.
   */
  readonly readiness: readonly ItemReadiness[];
  readonly marker: EffectiveMarker | null;
  readonly components: readonly ComponentView<T>[];
  /** Component ordinal (1-based) of each stored index. */
  readonly componentByIndex: readonly number[];
  /**
   * The `‹n› ` tag for each derived position, empty when the list declares no
   * group edge or the row is done. One rule for every surface, so the widget
   * and the `list` output cannot disagree.
   */
  readonly tagByIndex: readonly string[];
  /** The component the marker points into; null when nothing is ready. */
  readonly activeComponent: ComponentView<T> | null;
  /**
   * The group gutter for each derived position: `╭n ` on a group's first member,
   * `╰n ` on its last, `│n ` on the members between, and spaces elsewhere. Empty
   * strings when the list declares no group edge.
   */
  readonly gutterByIndex: readonly string[];
  /** The gutter's column width; 0 when the list declares no group edge. */
  readonly gutterWidth: number;
}

/**
 * The group gutter: one column of bars collecting each group's declared members.
 * The corners mark a group's true first and last member in the full derived
 * order, so a scrolled or truncated view never claims a group ends where the
 * window cuts it. A group split by other rows keeps one ordinal on every member.
 */
const groupGutter = (
  list: MarkerListView<DependencyItem>,
  ordered: readonly number[],
  info: ComponentInfo,
): { readonly byIndex: readonly string[]; readonly width: number } => {
  const tagged = list.items.some((item) => (item.groups ?? []).length > 0);
  if (!tagged) return { byIndex: ordered.map(() => ""), width: 0 };
  const digits = String(info.members.length).length;
  const width = digits + 2;
  const members = new Map<number, number[]>();
  ordered.forEach((stored, position) => {
    const item = list.items[stored];
    if (item === undefined || (item.groups ?? []).length === 0) return;
    const ordinal = info.byIndex[stored] ?? 0;
    const positions = members.get(ordinal) ?? [];
    positions.push(position);
    members.set(ordinal, positions);
  });
  const byIndex = ordered.map(() => " ".repeat(width));
  for (const [ordinal, positions] of members) {
    const first = positions[0];
    const last = positions[positions.length - 1];
    const label = String(ordinal).padStart(digits);
    for (const position of positions) {
      const corner = position === first ? "╭" : position === last ? "╰" : "│";
      byIndex[position] = `${corner}${label} `;
    }
  }
  return { byIndex, width };
};

/** Build the one view of a list: derived order, readiness, marker, components. */
export const buildView = <T extends DependencyItem>(list: MarkerListView<T>): TrackerView<T> => {
  const ordered = orderedIndexes(list);
  const stored = readiness(list);
  const componentInfo = componentsOf(list);
  const components: ComponentView<T>[] = componentInfo.members.map((members, position) => {
    const items = members.flatMap((index) => {
      const item = list.items[index];
      return item === undefined ? [] : [item];
    });
    return {
      ordinal: position + 1,
      members: items,
      remaining: items.filter((item) => !item.done),
      mergedByGroup: items.some((item) => (item.groups ?? []).length > 0),
    };
  });
  const marker = effectiveMarkerOf(list, ordered, componentInfo);
  const gutter = groupGutter(list, ordered, componentInfo);
  // Tags exist to tell groups apart, so they appear once a list declares a
  // group edge; a dependency-only or edge-free list renders as before.
  const tagged = list.items.some((item) => (item.groups ?? []).length > 0);
  const tagByIndex = ordered.map((index) =>
    !tagged || list.items[index]?.done !== false ? "" : `‹${componentInfo.byIndex[index] ?? 0}› `,
  );
  const markerStored = marker === null ? undefined : ordered[marker.index];
  const activeComponent =
    markerStored === undefined
      ? null
      : (components[componentInfo.ordinalOf(markerStored) - 1] ?? null);
  // Derived order, items and readiness stay index-aligned: a stored index
  // outside the list (only a hand-edited snapshot) drops from all three.
  const rows = ordered.flatMap((index) => {
    const item = list.items[index];
    const state = stored[index];
    return item === undefined || state === undefined ? [] : [{ item, state }];
  });
  return {
    ordered: rows.map((row) => row.item),
    readiness: rows.map((row) => row.state),
    marker,
    components,
    componentByIndex: componentInfo.byIndex,
    tagByIndex,
    activeComponent,
    gutterByIndex: gutter.byIndex,
    gutterWidth: gutter.width,
  };
};
