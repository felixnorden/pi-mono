import type { JsonObject } from "@earendil-works/pi-ai";
import { Array as EffectArray, Option, Record as EffectRecord } from "effect";
import { type BoundaryKind, judgedChunkOf } from "../src/compaction/boundary.ts";
import {
  type CompactionCandidate,
  selectSubject,
  type Subject,
} from "../src/compaction/candidate.ts";
import { completedInActiveList } from "../src/compaction/completion.ts";
import { buildDigests, compactQuestions } from "../src/compaction/digest.ts";
import { formatItemRef } from "../src/core/deps.ts";
import type { DeclaredProduct, DeclaredReference, TrackerState } from "../src/core/domain.ts";
import { buildView } from "../src/core/view.ts";
import { textOf } from "./case-file.ts";
import type { TimedDecision } from "./session.ts";

/**
 * Derive one eval case per smart-compaction decision from a session's tracker
 * snapshots.
 *
 * The derivation calls the product's own pure functions, so a case is exactly
 * what the live settle path would have seen: `completedInActiveList` finds the
 * open → done transition, `judgedChunkOf` and `selectSubject` build the next
 * chunk's subject, and `buildDigests` plus `compactQuestions` produce the
 * classifier input. Nothing here re-implements that logic, so the corpus
 * cannot drift from the product.
 *
 * Snapshots must already be decoded (`decodeStateEffect` + `migrateState`), so
 * every item has a real id.
 */

/** One tracker snapshot with the timestamp of the session entry that carried it. */
export interface TimedSnapshot {
  readonly at: string;
  readonly state: TrackerState;
}

/** One judged candidate, as the classifier digest presents it. */
export interface EventCandidate {
  readonly ref: string;
  readonly text: string;
  /** The digest's capped description, when the item carried one. */
  readonly description?: string;
  readonly class: string;
  readonly relationship: string;
  /** The declarations the item carried, as authored. */
  readonly refs?: readonly DeclaredReference[];
  readonly produces?: readonly DeclaredProduct[];
  /** The next chunk every judged member belongs to. */
  readonly chunk?: EventChunk;
}

/** One item of the completed batch, as referenced prior work. */
export interface EventCompleted {
  readonly ref: string;
  readonly text: string;
  /** The item's description, when it carried one. Part of the batch text. */
  readonly description?: string;
}

/** One item of the active list at the decision. */
export interface EventItem {
  readonly id: number;
  readonly text: string;
  /** The item's description, when it carried one. */
  readonly description?: string;
  /** The declarations the item carried, as authored. */
  readonly refs?: readonly DeclaredReference[];
  readonly produces?: readonly DeclaredProduct[];
  readonly done: boolean;
  /** `listName:id` references to same-list items. */
  readonly deps: readonly string[];
  /** `listName:id` group partners. */
  readonly groups?: readonly string[];
}

/** One classifier question, without the constant `type` field. */
export interface EventQuestion {
  readonly key: string;
  readonly instructions: string;
  readonly criteria: Readonly<Record<string, string>>;
}

/** The next chunk's identity, as the digest named it. */
export interface EventChunk {
  readonly name: string;
  readonly members: readonly string[];
  readonly remaining: number;
  readonly ordinal: number;
}

/** One decision the live tracker would have taken. */
export interface CompletionEvent {
  /** Ordinal within the session, in time order. */
  readonly index: number;
  /**
   * Index into the snapshot array this event was derived from. The harvest uses
   * it to find the session entries that hold the work for the batch: the entries
   * between this snapshot and the one that produced the previous event.
   */
  readonly snapshotIndex: number;
  readonly at: string;
  readonly listId: number;
  readonly listName: string;
  /**
   * Every item of the active list at the decision, in list order. The batch and
   * the frontier are views of this list; storing the whole list lets a labeler
   * see the plan shape, including items that are blocked or already done.
   */
  readonly items: readonly EventItem[];
  readonly completedItemIds: readonly number[];
  /** The batch, by reference. Computed directly so an empty frontier keeps it. */
  readonly completed: readonly EventCompleted[];
  /** The judged frontier, capped at the harvest's candidate limit. */
  readonly candidates: readonly EventCandidate[];
  /** One question per judged candidate, in the same order. */
  readonly questions: readonly EventQuestion[];
  /** Ready candidates before the cap. Larger than `candidates.length` when capped. */
  readonly frontier: number;
  readonly itemCount: number;
  readonly openCount: number;
  readonly doneCount: number;
  /** Open items that declare at least one dependency. */
  readonly declaredDeps: number;
  /** The list's stored next marker, when it had one. */
  readonly markerId: number | null;
  /** The list's strict mode. */
  readonly strict: boolean;
  /** The effective marker's ref at the decision. */
  readonly marker?: string;
  /** The items the batch completed, by reference. */
  readonly justCompleted: readonly string[];
  /** The next chunk's identity, when the gate judged one. */
  readonly chunk?: EventChunk;
  /** The boundary gate's outcome for this event, when a record carried one. */
  readonly boundary?: BoundaryKind;
}

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !EffectArray.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const stringField = (record: Record<string, unknown>, key: string): string =>
  textOf(record[key], "");

/**
 * Read the digest back into a typed shape. A missing field yields an empty
 * string rather than failing the whole harvest; `manifest.json` reports how
 * many cases carried an empty field. The candidate list, when given, supplies
 * the declarations the digest rendered without resolved states, and the digest's
 * chunk identity is attached to every judged member.
 */
export const candidateViews = (
  digest: JsonObject,
  candidates: readonly CompactionCandidate[] = [],
): readonly EventCandidate[] => {
  const raw = digest.candidates;
  if (!EffectArray.isArray(raw)) return [];
  const chunk = chunkView(digest);
  return EffectArray.map(raw, (entry, index) => {
    const record = asRecord(entry);
    const candidate = candidates[index];
    // The stored description is the item's full text; the digest's cut is a
    // classifier concern and would truncate twice on a replay.
    const description = candidate?.description ?? stringField(record, "description");
    return {
      ref: stringField(record, "ref"),
      text: stringField(record, "text"),
      ...(description.length === 0 ? {} : { description }),
      class: stringField(record, "class"),
      relationship: stringField(record, "relationship"),
      ...(candidate?.refs === undefined || candidate.refs.length === 0
        ? {}
        : { refs: candidate.refs }),
      ...(candidate?.produces === undefined || candidate.produces.length === 0
        ? {}
        : { produces: candidate.produces }),
      ...(chunk === undefined ? {} : { chunk }),
    };
  });
};

/** The digest's chunk identity, when it carried one. */
export const chunkView = (digest: JsonObject): EventChunk | undefined => {
  const raw = digest.chunk;
  if (typeof raw !== "object" || raw === null || EffectArray.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const members = EffectArray.isArray(record.members)
    ? EffectArray.map(record.members, String)
    : [];
  const remaining = typeof record.remaining === "number" ? record.remaining : members.length;
  const ordinal = typeof record.ordinal === "number" ? record.ordinal : 1;
  return { name: stringField(record, "name"), members, remaining, ordinal };
};

export const questionViews = (
  candidates: readonly CompactionCandidate[],
  subject: Subject,
): readonly EventQuestion[] =>
  EffectArray.map(compactQuestions(candidates, subject), ({ key, question }) => ({
    key,
    instructions: question.instructions,
    criteria: EffectRecord.fromEntries(
      EffectArray.map(
        EffectRecord.toEntries(question.criteria as Readonly<Record<string, string>>),
        ([label, description]) => [label, String(description)] as const,
      ),
    ),
  }));

/**
 * The boundary outcome the live decision named for this event: the first
 * decision entry after the snapshot line. A record may name the candidate (the
 * classifier path) or carry no candidate row at all — proven, truncated and
 * mid-component keeps carry none — so a record that names a different
 * candidate belongs to another completion and is skipped.
 */
export const boundaryAfter = (
  decisions: readonly TimedDecision[],
  snapshotLine: number,
  ref: string | undefined,
): Option.Option<BoundaryKind> => {
  for (const entry of decisions) {
    if (entry.line <= snapshotLine) continue;
    const named = entry.record.candidateRef;
    if (named !== undefined && ref !== undefined && named !== ref) continue;
    const boundary = entry.record.boundary;
    // A record without an outcome cannot answer for this event, and a later
    // record belongs to a different settle.
    return boundary === undefined ? Option.none() : Option.some(boundary);
  }
  return Option.none();
};

/**
 * One event per open → done transition in the active list.
 *
 * `candidateLimit` bounds the stored next chunk, the way the product's
 * `maxCandidates` does: the subject is built from the gate's judged refs, so a
 * replay slices the same list the live decision judged.
 *
 * `boundaryFor` supplies the boundary outcome the live decision record carried
 * for this event. The derivation owns the event, so the outcome is recorded on
 * the event itself; the caller only says which outcome a record names. The
 * lookup receives the snapshot's index and the event's head ref, so it can join
 * the record the same way the harvest already does.
 */
export const deriveEvents = (
  snapshots: readonly TimedSnapshot[],
  candidateLimit: number,
  boundaryFor: (
    snapshotIndex: number,
    headRef: string | undefined,
  ) => BoundaryKind | undefined = () => undefined,
): readonly CompletionEvent[] => {
  const events: CompletionEvent[] = [];
  for (let index = 1; index < snapshots.length; index += 1) {
    const previous = snapshots[index - 1];
    const current = snapshots[index];
    if (previous === undefined || current === undefined) continue;
    const completedItemIds = completedInActiveList(previous.state, current.state);
    if (completedItemIds.length === 0) continue;
    const list = Option.getOrUndefined(
      EffectArray.findFirst(
        current.state.lists,
        (entry) => entry.id === current.state.activeListId,
      ),
    );
    if (list === undefined) continue;

    // The subject is the next chunk the effective marker points into, exactly
    // as the settle path builds it from the gate's judged refs.
    const view = buildView(list);
    const judged = judgedChunkOf({ view, listName: list.name });
    const marker = view.marker;
    const subject: Option.Option<Subject> =
      marker === null
        ? Option.none()
        : Option.flatMap(judged, (chunk) =>
            selectSubject({
              completion: { list, completedItemIds },
              refs: chunk.refs,
              markerRef: marker.ref,
              ordinal: chunk.ordinal,
              cap: candidateLimit,
            }),
          );
    const judgedCandidates = Option.match(subject, {
      onNone: (): readonly CompactionCandidate[] => [],
      onSome: (picked) => picked.candidates,
    });
    const head = judgedCandidates[0];
    const boundary = boundaryFor(
      index,
      head === undefined ? undefined : formatItemRef(head.listName, head.id),
    );
    // The digest always names a chunk; an event with no judged work carries an
    // empty one, so a stored case keeps the same shape either way.
    const digestSubject: Subject = Option.getOrElse(subject, () => ({
      chunk: { name: list.name, members: [], remaining: 0, ordinal: 1 },
      marker: marker?.ref ?? "",
      candidates: [],
    }));
    events.push({
      index: events.length,
      snapshotIndex: index,
      at: current.at,
      listId: list.id,
      listName: list.name,
      items: EffectArray.map(list.items, (item) => ({
        id: item.id,
        text: item.title,
        ...(item.description.length === 0 ? {} : { description: item.description }),
        ...(item.refs.length === 0 ? {} : { refs: item.refs }),
        ...(item.produces.length === 0 ? {} : { produces: item.produces }),
        done: item.done,
        deps: [...item.deps],
        ...(item.groups.length === 0 ? {} : { groups: [...item.groups] }),
      })),
      completedItemIds,
      completed: EffectArray.flatMap(completedItemIds, (id) => {
        const item = Option.getOrUndefined(
          EffectArray.findFirst(list.items, (entry) => entry.id === id),
        );
        return item === undefined
          ? []
          : [
              {
                ref: formatItemRef(list.name, id),
                text: item.title,
                ...(item.description.length === 0 ? {} : { description: item.description }),
              },
            ];
      }),
      candidates: candidateViews(
        buildDigests(judgedCandidates, [], digestSubject),
        judgedCandidates,
      ),
      questions: questionViews(judgedCandidates, digestSubject),
      frontier: judgedCandidates.length,
      itemCount: list.items.length,
      openCount: EffectArray.filter(list.items, (item) => !item.done).length,
      doneCount: EffectArray.filter(list.items, (item) => item.done).length,
      declaredDeps: EffectArray.filter(list.items, (item) => !item.done && item.deps.length > 0)
        .length,
      markerId: list.markerId ?? null,
      strict: list.strict,
      ...(view.marker === null ? {} : { marker: view.marker.ref }),
      justCompleted: EffectArray.map(completedItemIds, (id) => formatItemRef(list.name, id)),
      ...Option.match(subject, {
        onNone: () => ({}),
        onSome: (picked) => ({ chunk: picked.chunk }),
      }),
      ...(boundary === undefined ? {} : { boundary }),
    });
  }
  return events;
};
