import { Array as EffectArray, Option } from "effect";
import { at } from "../core/at.ts";
import { formatItemRef, parseItemRef } from "../core/deps.ts";
import type { DependencyItem } from "../core/deps.ts";
import type { DeclaredReference } from "../core/domain.ts";
import type { TrackerView } from "../core/view.ts";
import {
  fingerprintOf,
  resolveReferences,
  spanTextOf,
  type BatchFootprint,
  type FileProbe,
} from "./observations.ts";
import type { UsageBand } from "./thresholds.ts";

/**
 * The component boundary gate.
 *
 * One settle decision answers one question: does the just-completed work close
 * a chunk at a seam the tracker can prove? The proof has two halves, and both
 * must hold: every recorded write in the captured batch still resolves, and no
 * member of the next chunk declares a reference that no longer resolves. No
 * declarations at all is proven on the first half alone. Absent evidence never
 * proves: an empty footprint is `unproven`, which keeps a re-read of an already
 * consumed recorder from passing.
 *
 * A chunk is a connected piece of the completed item's declared component.
 * Group edges always fuse; a dependency edge that leaves done work for open
 * work is a seam and is cut. The closed chunk is the piece the completed item
 * sits in; it must be entirely done. The next chunk is the piece the effective
 * marker points into.
 *
 * Pure: no store, no runtime, and no second read of the footprint. The settle
 * step captures the footprint once and passes the plain value in.
 */

/** What one settle's boundary gate decided. */
export type BoundaryOutcome =
  | { readonly kind: "floor-veto" }
  | { readonly kind: "mid-component" }
  | {
      readonly kind: "proven";
      /** The closed chunk's members, in derived order: the summarised subject. */
      readonly subject: readonly string[];
      /** The next chunk's unfinished members, in derived order. */
      readonly judged: readonly string[];
      /** The next chunk's group ordinal, for the continuation. */
      readonly groupOrdinal: number;
    }
  | {
      readonly kind: "unproven";
      readonly judged: readonly string[];
      readonly groupOrdinal: number;
    }
  | {
      readonly kind: "truncated";
      /** How many members the closed chunk has. */
      readonly closed: number;
      readonly cap: number;
      readonly groupOrdinal: number;
    };

/** The outcome kinds a decision record may carry. */
export type BoundaryKind = BoundaryOutcome["kind"];

const BOUNDARY_OUTCOME = {
  floorVeto: (): BoundaryOutcome => ({ kind: "floor-veto" }),
  midComponent: (): BoundaryOutcome => ({ kind: "mid-component" }),
  truncated: (closed: number, cap: number, groupOrdinal: number): BoundaryOutcome => ({
    kind: "truncated",
    closed,
    cap,
    groupOrdinal,
  }),
  proven: (
    subject: readonly string[],
    judged: readonly string[],
    groupOrdinal: number,
  ): BoundaryOutcome => ({ kind: "proven", subject, judged, groupOrdinal }),
  unproven: (judged: readonly string[], groupOrdinal: number): BoundaryOutcome => ({
    kind: "unproven",
    judged,
    groupOrdinal,
  }),
};

/** The item fields the gate reads beyond the dependency view. */
interface GateItem extends DependencyItem {
  readonly refs?: readonly DeclaredReference[] | undefined;
}

export interface BoundaryInput<T extends GateItem = GateItem> {
  /** One list's derived view. */
  readonly view: TrackerView<T>;
  /** The list's name, for the refs the outcome reports. */
  readonly listName: string;
  /** The ids that transitioned to done in this list, in batch order. */
  readonly completedIds: readonly number[];
  readonly footprint: BatchFootprint;
  readonly band: UsageBand;
  readonly probe: FileProbe;
  /** The member cap: a closed chunk larger than this is never compacted. */
  readonly cap: number;
}

/**
 * The fingerprint a recorded write should have now. The recorder derives the
 * same value from the written region, so the two sides compare one scale.
 */
const currentWriteFingerprint = (text: string, spans: readonly string[]): string | undefined => {
  if (spans.length === 0) return fingerprintOf(text);
  const region = spanTextOf(text, EffectArray.join(spans, ","));
  return region === undefined ? undefined : fingerprintOf(region);
};

/**
 * The first proof half: the captured batch recorded at least one write and
 * every recorded write still resolves. A path must be readable; a recorded
 * fingerprint must still match the text at the recorded spans.
 */
export const writesSurvive = (footprint: BatchFootprint, probe: FileProbe): boolean => {
  if (footprint.wrote.length === 0) return false;
  return EffectArray.every(footprint.wrote, (entry) => {
    const text = probe.read(entry.path);
    if (text === undefined) return false;
    if (entry.fingerprint === undefined) return true;
    return currentWriteFingerprint(text, entry.spans) === entry.fingerprint;
  });
};

/**
 * The second proof half: no next-chunk member declares a reference that no
 * longer resolves. A declared product is a future write, so its absence is not
 * evidence either way and it is not checked.
 */
export const nextDeclaresUnreadable = (
  members: readonly GateItem[],
  footprint: BatchFootprint,
  probe: FileProbe,
): boolean =>
  EffectArray.some(members, (member) =>
    EffectArray.some(
      resolveReferences(member.refs ?? [], footprint, probe),
      (resolved) => resolved.state !== "readable",
    ),
  );

/** An item the gate can name: every chunk member carries a stored id. */
type Identified<T extends GateItem> = T & { readonly id: number };

/** One piece of the completed item's component, in derived order. */
interface Chunk<T extends GateItem> {
  readonly members: readonly Identified<T>[];
  /** The members that are not done, in derived order. */
  readonly remaining: readonly Identified<T>[];
  /** The component ordinal every member shares. */
  readonly ordinal: number;
}

/** The stored index of the first item with `id`, or -1. */
const positionOfId = <T extends GateItem>(view: TrackerView<T>, id: number): number =>
  Option.getOrElse(
    EffectArray.findFirstIndex(view.ordered, (item) => item.id === id),
    () => -1,
  );

/** The stored index of the item at a derived position. */
const storedIndexOf = <T extends GateItem>(view: TrackerView<T>, position: number): number =>
  at(view.readinessByIndex, position).index;

/** True when the dependency edge crosses done and open work: a seam. */
const isSeam = <T extends GateItem>(from: T, to: T): boolean => from.done !== to.done;

/**
 * Split the completed item's component into chunks. Group edges always fuse; a
 * dependency edge that leaves done work for open work is a seam. Members keep
 * their derived order.
 */
const chunksOf = <T extends GateItem>(
  component: { readonly ordinal: number; readonly members: readonly T[] },
  listName: string,
): readonly Chunk<T>[] => {
  // Only an item with an id can be a chunk member: an unassigned id cannot be
  // referenced, so it is never part of a summarisable piece.
  const members = EffectArray.filter(
    component.members,
    (item): item is Identified<T> => item.id !== undefined,
  );
  const byId = new Map<number, T>(EffectArray.map(members, (item) => [item.id, item]));
  const parent = new Map<number, number>(EffectArray.map(members, (item) => [item.id, item.id]));
  const find = (id: number): number => {
    const up = parent.get(id);
    if (up === undefined || up === id) return id;
    const root = find(up);
    parent.set(id, root);
    return root;
  };
  const union = (a: number, b: number): void => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parent.set(rootB, rootA);
  };
  for (const item of members) {
    for (const partner of item.groups ?? []) {
      const id = partnerId(partner, listName);
      if (id !== undefined && byId.has(id)) union(item.id, id);
    }
    for (const dep of item.deps ?? []) {
      const id = partnerId(dep, listName);
      const target = id === undefined ? undefined : byId.get(id);
      if (id === undefined || target === undefined) continue;
      if (!isSeam(item, target)) union(item.id, id);
    }
  }

  const groups = new Map<number, Identified<T>[]>();
  for (const item of members) {
    const root = find(item.id);
    const bucket = groups.get(root);
    if (bucket === undefined) groups.set(root, [item]);
    else bucket.push(item);
  }
  return EffectArray.map([...groups.values()], (chunkMembers) => ({
    members: chunkMembers,
    remaining: EffectArray.filter(chunkMembers, (item) => !item.done),
    ordinal: component.ordinal,
  }));
};

/** The numeric id of a stored `listName:id` partner reference, or undefined. */
const partnerId = (ref: string, listName: string): number | undefined => {
  const parsed = parseItemRef(ref, listName);
  return parsed === null || parsed.name !== listName ? undefined : parsed.id;
};

/** The refs of a set of items, in the order given. */
const refsOf = (listName: string, items: readonly { readonly id: number }[]): readonly string[] =>
  EffectArray.map(items, (item) => formatItemRef(listName, item.id));

/**
 * Judge one list's settle. Floor veto first, then the closed chunk, then the
 * seam proof; a closed chunk larger than the cap is truncated and never
 * compacted, whatever the proof would say.
 */
export const boundaryOutcome = <T extends GateItem>(input: BoundaryInput<T>): BoundaryOutcome => {
  if (input.band === "below-floor" || input.band === "unknown") return BOUNDARY_OUTCOME.floorVeto();

  const { view } = input;
  const completedPositions = EffectArray.filter(
    EffectArray.map(input.completedIds, (id) => positionOfId(view, id)),
    (position) => position >= 0,
  );
  if (completedPositions.length === 0) return BOUNDARY_OUTCOME.midComponent();

  const firstCompleted = completedPositions[0];
  if (firstCompleted === undefined) return BOUNDARY_OUTCOME.midComponent();
  const componentOrdinal = at(view.componentByIndex, storedIndexOf(view, firstCompleted));
  const component = Option.getOrUndefined(
    EffectArray.findFirst(view.components, (entry) => entry.ordinal === componentOrdinal),
  );
  if (component === undefined) return BOUNDARY_OUTCOME.midComponent();

  const chunks = chunksOf(component, input.listName);
  const completedSet = new Set(input.completedIds);
  const closed = Option.getOrUndefined(
    EffectArray.findFirst(chunks, (chunk) =>
      EffectArray.some(chunk.members, (item) => completedSet.has(item.id)),
    ),
  );
  // A chunk that still has open members has not closed: the work continues
  // inside it, so nothing may be summarised.
  if (closed === undefined || closed.remaining.length > 0) {
    return BOUNDARY_OUTCOME.midComponent();
  }

  // The next chunk is the piece the effective marker points into, which may be
  // a different declared component. Without a marker nothing is ready, so no
  // seam is crossed.
  const next = judgedChunkOf({ view, listName: input.listName });
  if (Option.isNone(next)) return BOUNDARY_OUTCOME.midComponent();

  const groupOrdinal = next.value.ordinal;
  const judged = next.value.refs;

  // The cap bounds the closed chunk. A larger chunk is never partially
  // summarised, and the outcome carries the notice's two numbers.
  if (closed.members.length > input.cap) {
    return BOUNDARY_OUTCOME.truncated(closed.members.length, input.cap, closed.ordinal);
  }
  const proven =
    writesSurvive(input.footprint, input.probe) &&
    !nextDeclaresUnreadable(next.value.members, input.footprint, input.probe);
  return proven
    ? BOUNDARY_OUTCOME.proven(refsOf(input.listName, closed.members), judged, groupOrdinal)
    : BOUNDARY_OUTCOME.unproven(judged, groupOrdinal);
};

/**
 * The next chunk the effective marker points into: its remaining members' refs
 * and its group ordinal. Pure and proof-free, so the eval harvest can rebuild
 * the same subject the live decision judged without a footprint.
 */
export const judgedChunkOf = <T extends GateItem>(input: {
  readonly view: TrackerView<T>;
  readonly listName: string;
}): Option.Option<{
  readonly refs: readonly string[];
  readonly ordinal: number;
  /** The chunk's remaining items, in derived order. */
  readonly members: readonly T[];
}> => {
  const marker = input.view.marker;
  if (marker === null) return Option.none();
  const position = positionOfId(input.view, marker.id);
  if (position < 0) return Option.none();
  const ordinal = at(input.view.componentByIndex, storedIndexOf(input.view, position));
  const component = Option.getOrUndefined(
    EffectArray.findFirst(input.view.components, (entry) => entry.ordinal === ordinal),
  );
  if (component === undefined) return Option.none();
  const chunk = Option.getOrUndefined(
    EffectArray.findFirst(chunksOf(component, input.listName), (entry) =>
      EffectArray.some(entry.members, (item) => item.id === marker.id),
    ),
  );
  if (chunk === undefined) return Option.none();
  return Option.some({
    refs: refsOf(input.listName, chunk.remaining),
    ordinal: chunk.ordinal,
    members: chunk.remaining,
  });
};

/**
 * Judge every completed list in batch patch order and return the first proven
 * boundary, else the first unproven one, else the first non-floor outcome. Two
 * lists never fold together: each outcome's refs name only its own list. The
 * tuple type says a settle always judges at least one list, so no caller has to
 * invent an outcome for an empty batch.
 */
export const firstBoundaryOutcome = <T extends GateItem>(
  inputs: readonly [BoundaryInput<T>, ...BoundaryInput<T>[]],
): BoundaryOutcome => {
  const [first, ...rest] = inputs;
  const firstOutcome = boundaryOutcome(first);
  const outcomes = [firstOutcome, ...EffectArray.map(rest, (input) => boundaryOutcome(input))];
  return (
    Option.getOrUndefined(
      EffectArray.findFirst(outcomes, (outcome) => outcome.kind === "proven"),
    ) ??
    Option.getOrUndefined(
      EffectArray.findFirst(outcomes, (outcome) => outcome.kind === "unproven"),
    ) ??
    firstOutcome
  );
};
