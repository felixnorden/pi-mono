import { defineDocFamily, type JsonObject } from "@earendil-works/pi-durable";
import { Option, Schema } from "effect";

export const Disposition = Schema.Literals([
  "accepted",
  "changes_requested",
  "rejected",
  "inconclusive",
]);
export type Disposition = Schema.Schema.Type<typeof Disposition>;

export const DISPOSITIONS = ["accepted", "changes_requested", "rejected", "inconclusive"] as const;

/** The reviewer's whole answer. One Schema serves decoding, generation and the message. */
export const DispositionAnswer = Schema.Struct({
  disposition: Disposition,
  note: Schema.optional(Schema.String),
});

export const ReviewEntry = Schema.Struct({
  child: Schema.Finite,
  runId: Schema.String,
  disposition: Disposition,
  note: Schema.NullOr(Schema.String),
  diagnostic: Schema.NullOr(Schema.String),
});

export const ReviewRecord = Schema.Struct({
  runId: Schema.String,
  reviewers: Schema.Array(ReviewEntry),
  aggregate: Disposition,
});
export type ReviewRecord = Schema.Schema.Type<typeof ReviewRecord>;
export type ReviewEntry = Schema.Schema.Type<typeof ReviewEntry>;

export const ReviewDoc = defineDocFamily<
  ReviewRecord & JsonObject,
  { readonly runId: string } & JsonObject
>({
  kind: "delegates.review",
  version: 1,
  scope: "session",
  family: true,
  initial: (seed) => ({ runId: seed.runId, reviewers: [], aggregate: "inconclusive" }),
  checkpointWhen: () => true,
});

/** Rejection wins; then a change request; then inconclusive; otherwise accepted. */
export const aggregate = (dispositions: readonly Disposition[]): Disposition => {
  if (dispositions.includes("rejected")) return "rejected";
  if (dispositions.includes("changes_requested")) return "changes_requested";
  if (dispositions.includes("inconclusive") || dispositions.length === 0) return "inconclusive";
  return "accepted";
};

export interface ReviewOutcome {
  readonly disposition: Disposition;
  readonly note: string | null;
}

const decode = Schema.decodeUnknownOption(DispositionAnswer);

const parseObject = (text: string): ReviewOutcome | undefined => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const result = decode(value);
  if (Option.isSome(result)) {
    return {
      disposition: result.value.disposition,
      note: result.value.note ?? null,
    };
  }
  return undefined;
};

/** The brace-balanced objects in the text, outermost first. */
const objects = (text: string): readonly string[] => {
  const found: string[] = [];
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let end = start; end < text.length; end += 1) {
      const character = text[end];
      if (inString) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === '"') inString = false;
      } else if (character === '"') inString = true;
      else if (character === "{") depth += 1;
      else if (character === "}") {
        depth -= 1;
        if (depth === 0) {
          found.push(text.slice(start, end + 1));
          start = end;
          break;
        }
      }
    }
  }
  return found;
};

/** The last object in the text that decodes as a disposition answer and ends the text. */
const lastObject = (text: string): ReviewOutcome | undefined => {
  const trimmed = text.trimEnd();
  for (const candidate of [...objects(trimmed)].reverse()) {
    if (!trimmed.endsWith(candidate)) continue;
    const parsed = parseObject(candidate);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
};

/**
 * Accepts the whole trimmed answer as one JSON object, or the last such object
 * at the end of a prose answer. Any other text yields `undefined`; never throws.
 */
export const parseDisposition = (answer: string): ReviewOutcome | undefined =>
  parseObject(answer.trim()) ?? lastObject(answer);

export const REVIEW_INSTRUCTION =
  'End your answer with one JSON object: {"disposition":"accepted"|"changes_requested"|"rejected"|"inconclusive","note":"..."}';

export const reviewRow = (input: {
  readonly child: number;
  readonly runId: string;
  readonly answer: string | null;
  readonly failure?: string;
}): ReviewEntry => {
  if (input.answer === null) {
    return {
      child: input.child,
      runId: input.runId,
      disposition: "inconclusive",
      note: null,
      diagnostic: input.failure ?? "no answer",
    };
  }
  const parsed = parseDisposition(input.answer);
  if (parsed === undefined) {
    return {
      child: input.child,
      runId: input.runId,
      disposition: "inconclusive",
      note: null,
      diagnostic: input.answer,
    };
  }
  return {
    child: input.child,
    runId: input.runId,
    disposition: parsed.disposition,
    note: parsed.note,
    diagnostic: null,
  };
};

export const reviewRecord = (runId: string, rows: readonly ReviewEntry[]): ReviewRecord => ({
  runId,
  reviewers: [...rows],
  aggregate: aggregate(rows.map((row) => row.disposition)),
});
