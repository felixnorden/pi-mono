import type { CommitPublication } from "@earendil-works/pi-durable";
import { Array as EffectArray, Effect, Option, Schema } from "effect";
import type { GatePendingRecord, RequestPendingRecord } from "../transport/contract.ts";

/**
 * The park facts a commit leaves behind: a pending gate or a pending request is
 * published upward so the supervisor's fold can answer for the run while its
 * child is gone. The durable park itself is untouched; this module only reads
 * the documents one commit wrote.
 */

export const GATE_DOC_KIND = "delegates.gate";
export const REQUEST_DOC_KIND = "delegates.request";

export type ParkedFact = GatePendingRecord | RequestPendingRecord;

/** The gate fields the supervisor's row renders. */
const GateValue = Schema.Struct({
  runId: Schema.String,
  gate: Schema.String,
  status: Schema.String,
  requestedAt: Schema.Finite,
  deadline: Schema.Finite,
  childRunIds: Schema.Array(Schema.String),
});

const RequestOption = Schema.Struct({
  label: Schema.String,
  description: Schema.NullOr(Schema.String),
  recommended: Schema.Boolean,
});

/** The request fields the supervisor's row renders. */
const RequestValue = Schema.Struct({
  runId: Schema.String,
  requestId: Schema.String,
  prompt: Schema.String,
  options: Schema.Array(RequestOption),
  allowOther: Schema.Boolean,
  status: Schema.String,
  requestedAt: Schema.Finite,
  deadline: Schema.Finite,
});

/** The questions as one JSON string on the wire, in the document's own shape. */
const Questions = Schema.Struct({
  prompt: Schema.String,
  options: Schema.Array(RequestOption),
  allowOther: Schema.Boolean,
});

const questionsJson = (value: typeof RequestValue.Type): Effect.Effect<string> =>
  Schema.encodeEffect(Schema.fromJsonString(Questions))({
    prompt: value.prompt,
    options: value.options,
    allowOther: value.allowOther,
  }).pipe(Effect.orDie);

const gateFact = (
  value: unknown,
  runId: string,
  sequence: number,
  at: number,
): Option.Option<ParkedFact> => {
  const decoded = Schema.decodeUnknownOption(GateValue)(value);
  if (Option.isNone(decoded)) return Option.none();
  const gate = decoded.value;
  if (gate.runId !== runId || gate.status !== "pending") return Option.none();
  return Option.some({
    kind: "gate",
    runId,
    sequence,
    at,
    gate: gate.gate,
    requestedAt: gate.requestedAt,
    deadline: gate.deadline,
    childRunIds: gate.childRunIds,
  });
};

const factOf = (
  kind: string,
  value: unknown,
  runId: string,
  sequence: number,
  at: number,
): Effect.Effect<Option.Option<ParkedFact>> => {
  if (kind === GATE_DOC_KIND) return Effect.succeed(gateFact(value, runId, sequence, at));
  if (kind !== REQUEST_DOC_KIND) return Effect.succeedNone;
  const decoded = Schema.decodeUnknownOption(RequestValue)(value);
  if (Option.isNone(decoded)) return Effect.succeedNone;
  const request = decoded.value;
  if (request.runId !== runId || request.status !== "pending") return Effect.succeedNone;
  return Effect.map(questionsJson(request), (questions) =>
    Option.some<ParkedFact>({
      kind: "request",
      runId,
      sequence,
      at,
      requestId: request.requestId,
      questions,
      requestedAt: request.requestedAt,
      deadline: request.deadline,
    }),
  );
};

/** Every pending gate or request the publication wrote, in change order. */
export const parkedFacts = (
  publication: CommitPublication,
  runId: string,
  at: number,
  /** The wire sequence the state used: a park fact folds in the same position. */
  sequence: number = publication.seq,
): Effect.Effect<readonly ParkedFact[]> =>
  Effect.forEach(
    publication.changes,
    (change) =>
      change.type === "document" && change.kind === "change"
        ? factOf(change.record.kind, change.value, runId, sequence, at)
        : Effect.succeedNone,
    { concurrency: 1 },
  ).pipe(Effect.map((facts) => EffectArray.getSomes(facts)));
