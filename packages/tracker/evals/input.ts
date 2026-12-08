/* oxlint-disable effecttsgo/global-json, effecttsgo/prefer-effect-array -- imports no Effect module, so the Effect-native form is unavailable */
import type { JsonObject } from "@earendil-works/pi-ai";
import type { CandidateClass, CompactionCandidate, Subject } from "../src/compaction/candidate.ts";
import { buildDigests, compactQuestions } from "../src/compaction/digest.ts";
import { formatItemRef, parseItemRef } from "../src/core/deps.ts";
import type { CompactionQuestion } from "../src/compaction/classifier.ts";
import type { StoredCase, StoredChunk } from "./case-file.ts";
import type { CaseFacts } from "./facts.ts";
import { candidateViews, questionViews } from "./derive.ts";

/**
 * Rebuild the classifier input from a stored case.
 *
 * `cases.jsonl` keeps the digest and the questions as the product rendered
 * them, not the candidates behind them. The candidates are still recoverable:
 * every judged candidate carries its ref and the whole completed batch as
 * `completed`, so `listName`, `id`, and `completed` follow from the case alone,
 * and the stored chunk supplies the subject.
 *
 * `replayMatches` proves the rebuild: it re-renders the digest and the
 * questions and compares them with the stored copies. The eval corpus passes
 * for every labeled case, so a frozen answer belongs to the input the product
 * would have sent.
 */

/** The stored candidate class, narrowed. The corpus only holds the two. */
const classOf = (value: string): CandidateClass =>
  value === "dependent-successor" ? "dependent-successor" : "ready-queue";

/** Rebuild the judged candidates, in decision order, from a stored case. */
export const candidatesOf = (stored: StoredCase): readonly CompactionCandidate[] => {
  const completed = stored.completed.map((item) => ({
    ref: item.ref,
    text: item.text,
    ...(item.description === undefined ? {} : { description: item.description }),
  }));
  // A candidate whose stored ref does not parse cannot be replayed, so it is
  // dropped rather than rebuilt with a placeholder id.
  return stored.candidates.flatMap((candidate) => {
    const parsed = parseItemRef(candidate.ref);
    if (parsed === null) return [];
    return [
      {
        class: classOf(candidate.class),
        listName: parsed.name,
        id: parsed.id,
        text: candidate.text,
        ...(candidate.description === undefined ? {} : { description: candidate.description }),
        completed,
        ...(candidate.refs === undefined ? {} : { refs: candidate.refs }),
        ...(candidate.produces === undefined ? {} : { produces: candidate.produces }),
      },
    ];
  });
};

/**
 * The stored next chunk, rebuilt as the subject the live decision judged. A
 * case written before the chunk fields existed gets a synthesized one-member
 * chunk, so the rebuild stays total; such a case cannot replay the v3 wording.
 */
export const subjectOf = (
  stored: StoredCase,
  candidates: readonly CompactionCandidate[],
): Subject => {
  const chunk: StoredChunk = stored.candidates[0]?.chunk ?? {
    name: candidates[0]?.listName ?? stored.list.name,
    members: candidates.map((candidate) => formatItemRef(candidate.listName, candidate.id)),
    remaining: candidates.length,
    ordinal: 1,
  };
  const head = candidates[0];
  const marker =
    stored.marker ??
    chunk.members[0] ??
    (head === undefined ? "" : formatItemRef(head.listName, head.id));
  return { chunk, marker, candidates };
};

/**
 * The exact digest and question set the product would send for this case.
 *
 * With frozen facts the digest carries the resolved declarations, exactly as
 * `settle.ts` sends them. Without facts it stays the stored projection, so an
 * older corpus keeps its meaning.
 */
export const classifierInput = (
  stored: StoredCase,
  facts?: CaseFacts,
): { readonly digest: JsonObject; readonly questions: readonly CompactionQuestion[] } => {
  const candidates = candidatesOf(stored);
  const subject = subjectOf(stored, candidates);
  const resolved =
    facts === undefined
      ? []
      : candidates.map((_, index) => (index === 0 ? facts.head : facts.diagnostics[index - 1]));
  const digestFacts = resolved.map((candidate) => ({
    references: candidate?.references ?? [],
    products: (candidate?.products ?? []).map((product) => ({
      product: { path: product.path },
      state: product.state,
    })),
  }));
  return {
    digest: buildDigests(candidates, digestFacts, subject),
    questions: compactQuestions(candidates, subject),
  };
};

/**
 * True when the stored batch names items the stored list still carries with the
 * same text. The digest's `completed` field is rebuilt from the batch, so only
 * the list is an independent copy of it; without this check a batch that drifted
 * from its list would replay as equal to itself.
 */
const batchMatchesList = (stored: StoredCase): boolean =>
  stored.completed.every((entry) => {
    const parsed = parseItemRef(entry.ref);
    // The ref must name the case's own list: a same-id item in another list is
    // not the item the batch completed.
    if (parsed === null || parsed.name !== stored.list.name) return false;
    const item = stored.list.items.find((candidate) => candidate.id === parsed.id);
    if (item === undefined || item.text !== entry.text) return false;
    return entry.description === undefined || item.description === entry.description;
  });

/** True when the rebuild reproduces every stored view of the input. */
export const replayMatches = (stored: StoredCase): boolean => {
  const candidates = candidatesOf(stored);
  const subject = subjectOf(stored, candidates);
  const digest = buildDigests(candidates, [], subject);
  return (
    batchMatchesList(stored) &&
    JSON.stringify(candidateViews(digest, candidates)) === JSON.stringify(stored.candidates) &&
    JSON.stringify(questionViews(candidates, subject)) === JSON.stringify(stored.questions)
  );
};
