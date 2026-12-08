import { Array as EffectArray, Option } from "effect";
import { formatItemRef, parseItemRef } from "../core/deps.ts";
import type { DeclaredProduct, DeclaredReference } from "../core/domain.ts";
import type { PendingCompletion } from "./completion.ts";

/** Why the candidate was chosen; the classifier question is keyed by this. */
export type CandidateClass = "dependent-successor" | "ready-queue";

/**
 * The next chunk as the decision presents it: its identity, the marker that
 * heads it, and the judged members (marker first, capped).
 */
export interface Subject {
  readonly chunk: {
    /** The list the chunk belongs to. */
    readonly name: string;
    /** The judged members' refs, marker first, capped. */
    readonly members: readonly string[];
    /** How many members the chunk has left, before the cap. */
    readonly remaining: number;
    /** The chunk's group ordinal. */
    readonly ordinal: number;
  };
  /** The effective marker's ref: the chunk's head. */
  readonly marker: string;
  /** One candidate per judged member, marker first. */
  readonly candidates: readonly CompactionCandidate[];
}

/** One item from the completed batch, as referenced prior work. */
export interface CompletedItem {
  readonly ref: string;
  readonly text: string;
  /** The item's description, when it carries one. Part of the batch text. */
  readonly description?: string;
}

/** The single next unfinished item, with the batch as referenced prior work. */
export interface CompactionCandidate {
  readonly class: CandidateClass;
  readonly listName: string;
  readonly id: number;
  /** The item's title. */
  readonly text: string;
  /** The item's description, when it carries one. */
  readonly description?: string;
  /** Every item completed since the last decision. Never the subject. */
  readonly completed: readonly CompletedItem[];
  /** The item's declared references, when it carries any. */
  readonly refs?: readonly DeclaredReference[];
  /** The item's declared products, when it carries any. */
  readonly produces?: readonly DeclaredProduct[];
}

/** The numeric id of a same-list `listName:id` reference, or undefined. */
const refId = (ref: string, listName: string): number | undefined => {
  const parsed = parseItemRef(ref, listName);
  return parsed === null || parsed.name !== listName ? undefined : parsed.id;
};

/**
 * The judged subject: the next chunk's remaining members, marker first, in
 * derived order and capped. The gate supplies the ordered refs and the ordinal;
 * this function supplies the items and their chunk-relative class.
 *
 * A member is a `dependent-successor` only when it is transitively reachable
 * from a completed item along dependency edges that stay inside the chunk. A
 * member outside the chunk never counts, so the class means "follows work in
 * this chunk", not "somewhere downstream of the batch".
 *
 * Returns `None` when the gate judged nothing (nothing is ready), which keeps
 * the context upstream.
 */
export const selectSubject = (input: {
  readonly completion: PendingCompletion;
  /** The gate's ordered refs for the next chunk's remaining members. */
  readonly refs: readonly string[];
  /** The effective marker's ref: the chunk's head, placed first. */
  readonly markerRef: string;
  /** The group ordinal the gate reported. */
  readonly ordinal: number;
  /** The remaining-member cap. */
  readonly cap: number;
}): Option.Option<Subject> => {
  const { list } = input.completion;
  const refs = input.refs;
  if (refs.length === 0) return Option.none();

  const ordered = [
    ...(refs.includes(input.markerRef) ? [input.markerRef] : []),
    ...EffectArray.filter(refs, (ref) => ref !== input.markerRef),
  ];
  const members = ordered.slice(0, Math.max(1, input.cap));
  const memberIds = new Set(
    EffectArray.filter(
      EffectArray.map(refs, (ref) => refId(ref, list.name)),
      (id): id is number => id !== undefined,
    ),
  );

  // Who depends on whom, from the stored refs. The walk starts at the completed
  // batch and continues only through chunk members.
  const dependents = new Map<number, readonly number[]>();
  for (const item of list.items) {
    for (const dep of item.deps ?? []) {
      const predecessor = refId(dep, list.name);
      const id = item.id;
      if (predecessor === undefined || id === undefined) continue;
      dependents.set(predecessor, [...(dependents.get(predecessor) ?? []), id]);
    }
  }
  const dependent = new Set<number>();
  const seen = new Set<number>(input.completion.completedItemIds);
  const queue = [...input.completion.completedItemIds];
  while (queue.length > 0) {
    const id = queue.shift();
    if (id === undefined) break;
    for (const next of dependents.get(id) ?? []) {
      if (seen.has(next) || !memberIds.has(next)) continue;
      seen.add(next);
      dependent.add(next);
      queue.push(next);
    }
  }

  const completed: CompletedItem[] = EffectArray.flatMap(
    input.completion.completedItemIds,
    (id) => {
      const item = Option.getOrUndefined(
        EffectArray.findFirst(list.items, (candidate) => candidate.id === id),
      );
      if (item === undefined) return [];
      return [
        {
          ref: formatItemRef(list.name, id),
          text: item.title,
          ...(item.description === undefined || item.description.length === 0
            ? {}
            : { description: item.description }),
        },
      ];
    },
  );

  const candidates: CompactionCandidate[] = [];
  for (const ref of members) {
    const id = refId(ref, list.name);
    const item =
      id === undefined
        ? undefined
        : Option.getOrUndefined(EffectArray.findFirst(list.items, (entry) => entry.id === id));
    if (item === undefined || id === undefined) continue;
    candidates.push({
      class: dependent.has(id) ? "dependent-successor" : "ready-queue",
      listName: list.name,
      id,
      text: item.title,
      ...(item.description === undefined || item.description.length === 0
        ? {}
        : { description: item.description }),
      completed,
      ...(item.refs.length === 0 ? {} : { refs: item.refs }),
      ...(item.produces.length === 0 ? {} : { produces: item.produces }),
    });
  }
  if (candidates.length === 0) return Option.none();

  return Option.some({
    chunk: {
      name: list.name,
      // Every judged member resolves (a non-resolving ref was skipped above).
      members: EffectArray.map(candidates, (candidate) => formatItemRef(list.name, candidate.id)),
      remaining: refs.length,
      ordinal: input.ordinal,
    },
    marker: input.markerRef,
    candidates,
  });
};
