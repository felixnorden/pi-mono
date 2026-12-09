/* oxlint-disable effecttsgo/async-function -- the ask tool's execute and cancel are ToolRegistration members */
import type { Context } from "@earendil-works/chord/context";
import {
  defineDoc,
  defineDocFamily,
  defineSignal,
  defineTool,
  type JsonObject,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolPark,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import {
  Array as EffectArray,
  Cause,
  Effect,
  Schema,
  String as EffectString,
  Option,
} from "effect";
import type { SessionAccess } from "../../runtime/access.ts";
import type { HarnessClosed, HarnessFailure } from "../../runtime/bridge.ts";
import { CommitService, type Committer } from "../../runtime/commit.ts";
import { operationContext } from "../../runtime/context.ts";
import { DurableHarness } from "../../runtime/harness.ts";
import { errorFields, type LogSink } from "../../runtime/log.ts";
import type { SessionRuntime } from "../../runtime/session.ts";
import { taskId as toTaskId } from "../ids.ts";
import { ToolkitDoc } from "../toolkit.ts";
import { declared, decode } from "../tool-schema.ts";
import { blockedResult, DAY_MS } from "./gates.ts";

/** A prompt, an answer and a description are bounded; a refusal names the field and its bound. */
export const PROMPT_MAX_BYTES = 4_096;
export const ANSWER_MAX_BYTES = 4_096;
export const LABEL_MAX_CHARS = 128;
export const DESCRIPTION_MAX_BYTES = 1_024;
export const MIN_OPTIONS = 2;
export const MAX_OPTIONS = 5;

export class InvalidRequestQuestion extends Schema.TaggedError<
  InvalidRequestQuestion,
  { readonly brand: unique symbol }
>()("InvalidRequestQuestion", { message: Schema.String }) {}
export class RequestNotFound extends Schema.TaggedError<
  RequestNotFound,
  { readonly brand: unique symbol }
>()("RequestNotFound", { message: Schema.String }) {}
export class RequestAlreadyAnswered extends Schema.TaggedError<
  RequestAlreadyAnswered,
  { readonly brand: unique symbol }
>()("RequestAlreadyAnswered", { message: Schema.String }) {}
export class RequestAlreadyDecided extends Schema.TaggedError<
  RequestAlreadyDecided,
  { readonly brand: unique symbol }
>()("RequestAlreadyDecided", { message: Schema.String }) {}
export class InvalidRequestAnswer extends Schema.TaggedError<
  InvalidRequestAnswer,
  { readonly brand: unique symbol }
>()("InvalidRequestAnswer", { message: Schema.String }) {}

/** The record holds the answer; the signal carries who woke the call, nothing else. */
export const RequestDecided = defineSignal({
  name: "delegates.request-decided",
  version: 1,
  schema: obj({ sessionId: str() }),
});

export const RequestOption = Schema.Struct({
  label: Schema.String,
  description: Schema.NullOr(Schema.String),
  recommended: Schema.Boolean,
});
export type RequestOption = typeof RequestOption.Type;

export const RequestStatus = Schema.Literals(["pending", "answered", "expired", "cancelled"]);
export type RequestStatus = typeof RequestStatus.Type;

export const RequestRecord = Schema.Struct({
  runId: Schema.String,
  /** The child run whose conversation asked; the same as `runId` for a single launch. */
  childRunId: Schema.String,
  requestId: Schema.String,
  conversationId: Schema.Finite,
  prompt: Schema.String,
  options: Schema.Array(RequestOption),
  allowOther: Schema.Boolean,
  status: RequestStatus,
  taskIds: Schema.Array(Schema.Finite),
  requestedAt: Schema.Finite,
  deadline: Schema.Finite,
  answer: Schema.NullOr(Schema.String),
  answeredBy: Schema.NullOr(Schema.Struct({ sessionId: Schema.String })),
  reason: Schema.NullOr(Schema.String),
});
export type RequestRecord = typeof RequestRecord.Type;

export const RequestDoc = defineDocFamily<
  RequestRecord & JsonObject,
  { requestId: string } & JsonObject
>({
  kind: "delegates.request",
  version: 1,
  scope: "session",
  family: true,
  initial: (seed) => ({
    runId: "",
    childRunId: "",
    requestId: seed.requestId,
    conversationId: 0,
    prompt: "",
    options: [],
    allowOther: true,
    status: "pending",
    taskIds: [],
    requestedAt: 0,
    deadline: 0,
    answer: null,
    answeredBy: null,
    reason: null,
  }),
  checkpointWhen: () => true,
});

/** A read model: one row per request, written in the same commit as the record. */
export const RequestIndexRow = Schema.Struct({
  key: Schema.String,
  runId: Schema.String,
  requestId: Schema.String,
  requestedAt: Schema.Finite,
  deadline: Schema.Finite,
  status: RequestStatus,
});
export type RequestIndexRow = typeof RequestIndexRow.Type;

export const RequestIndexDoc = defineDoc<{ rows: RequestIndexRow[] } & JsonObject>({
  kind: "delegates.request-index",
  version: 1,
  scope: "session",
  initial: () => ({ rows: [] }),
  checkpointWhen: () => true,
});

/** The request id is the conversation and the call; it is stable across a wake and a resume. */
export const requestKey = (conversationId: number, callId: string): string =>
  `${conversationId}:${callId}`;

/**
 * The state a reader derives without a write: a pending record past its deadline
 * is expired, whatever its committed status says.
 */
export const requestState = (
  record: Pick<RequestRecord, "status" | "deadline">,
  now: number,
): RequestStatus =>
  record.status === "pending" && record.deadline > 0 && now >= record.deadline
    ? "expired"
    : record.status;

/** The stored record as a plain value; a draft may not outlive its commit. */
const recordOf = (doc: RequestRecord & JsonObject): RequestRecord => ({
  runId: doc.runId,
  childRunId: doc.childRunId,
  requestId: doc.requestId,
  conversationId: doc.conversationId,
  prompt: doc.prompt,
  options: EffectArray.map(doc.options, (option) => ({
    label: option.label,
    description: option.description,
    recommended: option.recommended,
  })),
  allowOther: doc.allowOther,
  status: doc.status,
  taskIds: [...doc.taskIds],
  requestedAt: doc.requestedAt,
  deadline: doc.deadline,
  answer: doc.answer,
  answeredBy: doc.answeredBy === null ? null : { sessionId: doc.answeredBy.sessionId },
  reason: doc.reason,
});

/** The index row a commit writes beside the record, in the same commit by the same writer. */
const upsertRow = (
  index: { rows: RequestIndexRow[] },
  key: string,
  record: Pick<RequestRecord, "runId" | "requestId" | "requestedAt" | "deadline" | "status">,
): void => {
  const row: RequestIndexRow = {
    key,
    runId: record.runId,
    requestId: record.requestId,
    requestedAt: record.requestedAt,
    deadline: record.deadline,
    status: record.status,
  };
  const at = Option.getOrElse(
    EffectArray.findFirstIndex(index.rows, (candidate) => candidate.key === key),
    () => -1,
  );
  if (at === -1) index.rows.push(row);
  else index.rows[at] = row;
};

const bytes = (text: string): number => Buffer.byteLength(text, "utf8");

const refusal = (message: string): InvalidRequestQuestion =>
  InvalidRequestQuestion.make({ message });

interface NormalizedOption {
  readonly label: string;
  readonly description: string | null;
  readonly recommended: boolean;
}
export type { NormalizedOption };

/** The exact fields the envelope carries, checked against the bounds before any write. */
export interface QuestionShape {
  readonly prompt: string;
  readonly options: readonly NormalizedOption[];
  readonly allowOther: boolean;
}

const normalizePrompt = (prompt: string): string => {
  const size = bytes(prompt);
  if (EffectString.trim(prompt).length === 0) {
    throw refusal(`The prompt is required; a prompt may be at most ${PROMPT_MAX_BYTES} bytes.`);
  }
  if (size > PROMPT_MAX_BYTES) {
    throw refusal(
      `The prompt is ${size} bytes; a prompt may be at most ${PROMPT_MAX_BYTES} bytes.`,
    );
  }
  return prompt;
};

const normalizeOptions = (
  options: readonly {
    readonly label: string;
    readonly description?: string | undefined;
    readonly recommended?: boolean | undefined;
  }[],
): NormalizedOption[] => {
  if (options.length === 1 || options.length > MAX_OPTIONS) {
    throw refusal(
      options.length === 1
        ? `An option list needs ${MIN_OPTIONS}-${MAX_OPTIONS} labels or none; omit options to ask ` +
            `for free text.`
        : `An option list holds at most ${MAX_OPTIONS} labels; this one has ${options.length}.`,
    );
  }
  const normalized: NormalizedOption[] = [];
  const labels = new Set<string>();
  let recommendedAt = -1;
  for (const [position, option] of options.entries()) {
    const index = position + 1;
    if (option.label.length === 0) {
      throw refusal(`Option ${index} has an empty label.`);
    }
    const labelLength = Array.from(option.label).length;
    if (labelLength > LABEL_MAX_CHARS) {
      throw refusal(
        `Option ${index} has a label of ${labelLength} characters; a label may be at ` +
          `most ${LABEL_MAX_CHARS} characters.`,
      );
    }
    const description = option.description ?? null;
    if (description !== null && bytes(description) > DESCRIPTION_MAX_BYTES) {
      throw refusal(
        `Option ${index} has a description of ${bytes(description)} bytes; a description may be ` +
          `at most ${DESCRIPTION_MAX_BYTES} bytes.`,
      );
    }
    const folded = EffectString.toLowerCase(option.label);
    if (labels.has(folded)) {
      throw refusal(`Option ${index} repeats the label "${option.label}"; labels must be unique.`);
    }
    labels.add(folded);
    const recommended = option.recommended ?? false;
    if (recommended) {
      if (recommendedAt !== -1) {
        throw refusal(
          `Options ${recommendedAt} and ${index} are both recommended; at most one option may be ` +
            `recommended.`,
        );
      }
      recommendedAt = index;
    }
    normalized.push({ label: option.label, description, recommended });
  }
  return normalized;
};

const normalizedQuestion = (input: {
  readonly prompt: string;
  readonly options?: readonly {
    readonly label: string;
    readonly description?: string | undefined;
    readonly recommended?: boolean | undefined;
  }[];
  readonly allowOther?: boolean | undefined;
}): QuestionShape => {
  const options = normalizeOptions(input.options ?? []);
  const allowOther = input.allowOther ?? true;
  if (!allowOther && options.length === 0) {
    throw refusal(
      "A request with no options must allow free text; add options or leave allowOther true.",
    );
  }
  return { prompt: normalizePrompt(input.prompt), options, allowOther };
};

/** One commit expires the record and its row; the caller reports the refusal. */
export const expireRequest = Effect.fn("expireRequest")(function* (
  api: ToolExecutionApi,
  key: string,
  context: Context,
): Effect.fn.Return<void, HarnessClosed | HarnessFailure, CommitService> {
  const commit = yield* CommitService;
  // A delegating closure, never the borrowed member: `ToolExecutionApi.commit` is a
  // released method, so its reference is unbound as far as the type checker sees.
  const committer: Committer = (change, commitContext, options) =>
    api.commit(change, commitContext, options);
  yield* commit.commit(
    committer,
    context,
    Effect.fnUntraced(function* (tx) {
      const doc = yield* tx.doc(RequestDoc, key, { requestId: key });
      if (doc.status === "pending") {
        doc.status = "expired";
        doc.reason = "deadline";
      }
      const index = yield* tx.doc(RequestIndexDoc);
      upsertRow(index, key, recordOf(doc));
    }),
  );
});

export interface QuestionRequest {
  readonly key: string;
  readonly runId: string;
  readonly childRunId: string;
  readonly conversationId: number;
  readonly prompt: string;
  readonly options?: readonly {
    readonly label: string;
    readonly description?: string | undefined;
    readonly recommended?: boolean | undefined;
  }[];
  readonly allowOther?: boolean | undefined;
  readonly until: number;
}

/**
 * One commit writes the pending record, its parked task and its index row. The
 * record it returns is the one the tool must act on: an answer may have landed
 * between the tool's read and this commit.
 */
export const requestQuestion = Effect.fn("requestQuestion")(function* (
  api: ToolExecutionApi,
  request: QuestionRequest,
  context: Context,
): Effect.fn.Return<RequestRecord, HarnessClosed | HarnessFailure, CommitService> {
  const question = normalizedQuestion(request);
  const commit = yield* CommitService;
  // A delegating closure, never the borrowed member: `ToolExecutionApi.commit` is a
  // released method, so its reference is unbound as far as the type checker sees.
  const committer: Committer = (change, commitContext, options) =>
    api.commit(change, commitContext, options);
  return yield* commit.commit(
    committer,
    context,
    Effect.fnUntraced(function* (tx) {
      const doc = yield* tx.doc(RequestDoc, request.key, { requestId: request.key });
      if (doc.status !== "pending") return recordOf(doc);
      if (doc.requestedAt === 0) {
        doc.runId = request.runId;
        doc.childRunId = request.childRunId;
        doc.requestId = request.key;
        doc.conversationId = request.conversationId;
        doc.prompt = question.prompt;
        doc.options = EffectArray.map(question.options, (option) => ({
          label: option.label,
          description: option.description,
          recommended: option.recommended,
        }));
        doc.allowOther = question.allowOther;
        doc.requestedAt = api.now();
        doc.deadline = request.until;
      }
      const taskIds = doc.taskIds ?? [];
      if (!taskIds.includes(api.taskId)) taskIds.push(api.taskId);
      doc.taskIds = taskIds;
      const index = yield* tx.doc(RequestIndexDoc);
      upsertRow(index, request.key, recordOf(doc));
      return recordOf(doc);
    }),
  );
});

const answerResult = (answer: string): ToolExecutionResult => ({
  output: [{ type: "text", text: `The user answered: ${answer}` }],
  structuredOutput: { answer, source: "user" },
});

const AskOption = Schema.Struct({
  label: Schema.String,
  description: Schema.optional(Schema.String),
  recommended: Schema.optional(Schema.Boolean),
});
const AskOptionList = Schema.Array(AskOption);
const AskParameters = Schema.Struct({
  prompt: Schema.String,
  options: Schema.optional(AskOptionList),
  allowOther: Schema.optional(Schema.Boolean),
});
const AskArgs = declared(AskParameters);
const AskOutput = Schema.Struct({ answer: Schema.String, source: Schema.Literal("user") });
const AskResult = declared(AskOutput);

/**
 * The child-facing question. It writes one pending request, then parks on the
 * decision; a replay reads the committed record instead of asking twice.
 */
export const askTool = (log: LogSink, access: SessionAccess["Service"]): ToolRegistration =>
  defineTool({
    name: "ask",
    description:
      "Ask the user one question and wait for the answer. Use it only when the answer changes " +
      "your next step; give 2-5 options when the answer is a choice.",
    parameters: AskArgs.json,
    callers: ["model"],
    replay: "safe",
    structuredOutputSchema: AskResult.json,
    execute: async (raw, api, context): Promise<ToolExecutionResult | ToolPark> => {
      const toolkit = await api.snapshot(ToolkitDoc, api.conversationId, context);
      if (toolkit === undefined) return blockedResult("ask needs a child conversation.");
      const { prompt, options, allowOther } = decode(AskArgs.schema, raw);
      const key = requestKey(api.conversationId, api.callId);
      const record = await api.snapshot(RequestDoc, key, context);
      if (record?.status === "answered") return answerResult(record.answer ?? "");
      if (record?.status === "pending" && requestState(record, api.now()) === "expired") {
        await Effect.runPromise(access.run(expireRequest(api, key, context)));
        return blockedResult(
          `Request ${key} expired before an answer; its deadline was ${record.deadline}.`,
        );
      }
      if (record !== undefined && record.status !== "pending") {
        const reason =
          record.reason === null ? record.status : `${record.status}: ${record.reason}`;
        return blockedResult(`Request ${key} was not answered (${reason}).`);
      }
      // The record owns the deadline; the memo only fixes the first call's value.
      const until =
        record?.status === "pending"
          ? record.deadline
          : await api.memo(`request.deadline.${key}`, api.now() + DAY_MS, context);
      let committed: RequestRecord;
      try {
        committed = await Effect.runPromise(
          access.run(
            requestQuestion(
              api,
              {
                key,
                runId: toolkit.runId,
                childRunId: toolkit.childRunId,
                conversationId: api.conversationId,
                prompt,
                ...(options === undefined ? {} : { options }),
                ...(allowOther === undefined ? {} : { allowOther }),
                until,
              },
              context,
            ),
          ),
        );
      } catch (error) {
        if (Schema.is(InvalidRequestQuestion)(error)) return blockedResult(error.message);
        throw error;
      }
      // An answer can land between the read above and this commit; the signal then reaches no
      // registered task, so return the outcome instead of parking (decision 37).
      if (committed.status === "answered") return answerResult(committed.answer ?? "");
      if (committed.status !== "pending") {
        return blockedResult(`Request ${key} was not answered (${committed.status}).`);
      }
      return {
        kind: "sleep",
        checkpoint: { args: raw as JsonObject },
        signals: [RequestDecided.key(key)],
        until,
      };
    },
    // Durable's only cleanup hook: an aborted parked call must not leave a pending request behind.
    cancel: async (_args, api, context) => {
      const key = requestKey(api.conversationId, api.callId);
      const cancelled = await Effect.runPromise(
        access.run(
          Effect.flatMap(CommitService, (commit) =>
            commit.commit(
              (change, commitContext, options) => api.commit(change, commitContext, options),
              context,
              Effect.fnUntraced(function* (tx) {
                const doc = yield* tx.doc(RequestDoc, key, { requestId: key });
                if (doc.status !== "pending") return undefined;
                doc.status = "cancelled";
                doc.reason = "stopped";
                const index = yield* tx.doc(RequestIndexDoc);
                upsertRow(index, key, recordOf(doc));
                return { runId: doc.runId, requestId: key };
              }),
            ),
          ),
        ),
      );
      if (cancelled !== undefined) log.write("info", "request.cancelled", cancelled);
    },
  });

/** Every request record of one run, or of the whole session, oldest first. */
export const requestRecords = Effect.fn("requestRecords")(function* (
  runId?: string,
): Effect.fn.Return<readonly RequestRecord[], never, DurableHarness> {
  const harness = yield* DurableHarness;
  const index = yield* Effect.orDie(harness.snapshot(RequestIndexDoc));
  const rows = EffectArray.filter(
    index?.rows ?? [],
    (row) => runId === undefined || row.runId === runId,
  );
  const records: RequestRecord[] = [];
  for (const row of rows) {
    const record = yield* Effect.orDie(harness.snapshot(RequestDoc, row.key));
    if (record !== undefined) records.push(record);
  }
  return records.sort((left, right) => left.requestedAt - right.requestedAt);
});

/** Pending requests of one run, or of the whole session, oldest first. */
export const pendingRequests = Effect.fn("pendingRequests")(function* (
  now: number,
  runId?: string,
): Effect.fn.Return<readonly RequestRecord[], never, DurableHarness> {
  const records = yield* requestRecords(runId);
  return EffectArray.filter(records, (record) => requestState(record, now) === "pending");
});

const answerRefusal = (message: string): InvalidRequestAnswer =>
  InvalidRequestAnswer.make({ message });

const NUMBERED = /^\d+\.\s+/;
const NUMBER = /^\d+$/;

/**
 * Trim, compare case-insensitively, strip a leading `N. ` and accept an in-range
 * number. Free text is trimmed and canonicalized when it matches a label; a
 * mismatch is refused and names the allowed labels.
 */
export const normalizeAnswer = (record: RequestRecord, raw: string): string => {
  const trimmed = EffectString.trim(raw);
  if (trimmed.length === 0) {
    throw answerRefusal("An answer is required.");
  }
  const size = bytes(trimmed);
  if (size > ANSWER_MAX_BYTES) {
    throw answerRefusal(
      `The answer is ${size} bytes; an answer may be at most ${ANSWER_MAX_BYTES} bytes.`,
    );
  }
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  const candidate = EffectString.trim(trimmed.replace(NUMBERED, ""));
  const folded = EffectString.toLowerCase(candidate);
  const match = Option.getOrUndefined(
    EffectArray.findFirst(
      record.options,
      (option) => EffectString.toLowerCase(option.label) === folded,
    ),
  );
  if (match !== undefined) return match.label;
  const labels = EffectArray.join(
    EffectArray.map(record.options, (option) => option.label),
    ", ",
  );
  if (NUMBER.test(candidate)) {
    const option = record.options[Number(candidate) - 1];
    if (option !== undefined) return option.label;
    if (!record.allowOther) {
      throw answerRefusal(
        `The answer ${candidate} is outside the options; they are numbered 1-${record.options.length}. ` +
          `The labels are: ${labels}.`,
      );
    }
  }
  if (!record.allowOther) {
    throw answerRefusal(`An answer must be one of: ${labels || "(none)"}.`);
  }
  return trimmed;
};

export interface RequestDecisionInput {
  readonly run: string;
  readonly request: string;
  readonly sessionId: string;
}

export interface RequestDecisionOutcome {
  readonly record: RequestRecord;
  readonly deliveredTaskIds: readonly number[];
  readonly endedTaskIds: readonly number[];
}

/** One signal per parked task; `closed` and `not_found` end it, everything else is delivered. */
const deliver = Effect.fnUntraced(function* (
  runtime: SessionRuntime,
  key: string,
  record: RequestRecord,
): Effect.fn.Return<RequestDecisionOutcome, HarnessClosed | HarnessFailure, DurableHarness> {
  const harness = yield* DurableHarness;
  const deliveredTaskIds: number[] = [];
  const endedTaskIds: number[] = [];
  for (const taskId of new Set(record.taskIds)) {
    const delivery = yield* harness.signal(toTaskId(taskId), RequestDecided, key, {
      sessionId: runtime.sessionId,
    });
    if (delivery === "closed" || delivery === "not_found") endedTaskIds.push(taskId);
    else deliveredTaskIds.push(taskId);
  }
  return { record, deliveredTaskIds, endedTaskIds };
});

const decidedRefusal = (record: RequestRecord): RequestAlreadyDecided => {
  const reason = record.reason === null ? record.status : `${record.status}: ${record.reason}`;
  return RequestAlreadyDecided.make({
    message: `Request ${record.requestId} is ${reason}.`,
  });
};

const answeredRefusal = (record: RequestRecord): RequestAlreadyAnswered =>
  RequestAlreadyAnswered.make({
    message: `Request ${record.requestId} is already ${record.status}.`,
  });

/** The record a control write addresses, or a refusal for an unknown request or another run. */
const loadRequest = Effect.fnUntraced(function* (
  input: RequestDecisionInput,
): Effect.fn.Return<RequestRecord, never, DurableHarness> {
  const harness = yield* DurableHarness;
  const current = yield* Effect.orDie(harness.snapshot(RequestDoc, input.request));
  if (current === undefined || (current.runId !== input.run && current.childRunId !== input.run)) {
    throw RequestNotFound.make({
      message: `Request ${input.request} of run ${input.run} not found.`,
    });
  }
  return current;
});

/** A pending record past its deadline is committed expired before anything else is read. */
const expireBeforeDeciding = Effect.fnUntraced(function* (
  record: RequestRecord,
  runtime: SessionRuntime,
): Effect.fn.Return<void, HarnessClosed | HarnessFailure, DurableHarness | CommitService> {
  if (record.status !== "pending" || requestState(record, runtime.now()) !== "expired")
    return yield* Effect.void;
  const harness = yield* DurableHarness;
  const commit = yield* CommitService;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const signal = yield* Effect.abortSignal;
      const context = operationContext(signal);
      yield* commit.commit(
        harness.commit,
        context,
        Effect.fnUntraced(function* (tx) {
          const doc = yield* tx.doc(RequestDoc, record.requestId, { requestId: record.requestId });
          if (doc.status === "pending") {
            doc.status = "expired";
            doc.reason = "deadline";
          }
          const index = yield* tx.doc(RequestIndexDoc);
          upsertRow(index, record.requestId, recordOf(doc));
        }),
      );
      throw RequestAlreadyDecided.make({
        message: `Request ${record.requestId} expired before an answer.`,
      });
    }),
  );
});

/**
 * One commit wins the answer and updates its index row; only the winner signals
 * the parked tasks. A second answer, a wrong run, an expired or declined request
 * and an answer outside the options are refused without a commit.
 */
export const answerRequest = Effect.fn("answerRequest")(function* (
  input: RequestDecisionInput & { readonly answer: string },
  runtime: SessionRuntime,
): Effect.fn.Return<
  RequestDecisionOutcome,
  HarnessClosed | HarnessFailure,
  DurableHarness | CommitService
> {
  const harness = yield* DurableHarness;
  const commit = yield* CommitService;
  const current = yield* loadRequest(input);
  yield* expireBeforeDeciding(current, runtime);
  if (current.status === "answered") throw answeredRefusal(current);
  if (current.status !== "pending") throw decidedRefusal(current);
  const answer = normalizeAnswer(current, input.answer);
  const key = current.requestId;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const signal = yield* Effect.abortSignal;
      const context = operationContext(signal);
      const committed = yield* commit.commit(
        harness.commit,
        context,
        Effect.fnUntraced(function* (tx) {
          const doc = yield* tx.doc(RequestDoc, key, { requestId: key });
          const won = doc.status === "pending";
          if (won) {
            doc.status = "answered";
            doc.answer = answer;
            doc.answeredBy = { sessionId: input.sessionId };
            doc.reason = null;
          }
          const index = yield* tx.doc(RequestIndexDoc);
          upsertRow(index, key, recordOf(doc));
          return { won, record: recordOf(doc) };
        }),
      );
      if (!committed.won) {
        throw committed.record.status === "answered"
          ? answeredRefusal(committed.record)
          : decidedRefusal(committed.record);
      }
      return yield* deliver(runtime, key, committed.record);
    }),
  );
});

/** One commit cancels the request with reason `declined`, then wakes the parked calls. */
export const declineRequest = Effect.fn("declineRequest")(function* (
  input: RequestDecisionInput,
  runtime: SessionRuntime,
): Effect.fn.Return<
  RequestDecisionOutcome,
  HarnessClosed | HarnessFailure,
  DurableHarness | CommitService
> {
  const harness = yield* DurableHarness;
  const commit = yield* CommitService;
  const current = yield* loadRequest(input);
  yield* expireBeforeDeciding(current, runtime);
  if (current.status === "answered") throw answeredRefusal(current);
  if (current.status !== "pending") throw decidedRefusal(current);
  const key = current.requestId;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const signal = yield* Effect.abortSignal;
      const context = operationContext(signal);
      const committed = yield* commit.commit(
        harness.commit,
        context,
        Effect.fnUntraced(function* (tx) {
          const doc = yield* tx.doc(RequestDoc, key, { requestId: key });
          const won = doc.status === "pending";
          if (won) {
            doc.status = "cancelled";
            doc.reason = "declined";
            doc.answeredBy = { sessionId: input.sessionId };
          }
          const index = yield* tx.doc(RequestIndexDoc);
          upsertRow(index, key, recordOf(doc));
          return { won, record: recordOf(doc) };
        }),
      );
      if (!committed.won) throw decidedRefusal(committed.record);
      return yield* deliver(runtime, key, committed.record);
    }),
  );
});

/** Every decided request is retired this long after it was requested. */
export const PRUNE_AFTER_MS = 7 * DAY_MS;

/**
 * Stop cancels every pending request of the run in one commit, then wakes the
 * parked calls with no answer. It runs after the abort, before the settling read.
 */
export const cancelRequests = Effect.fn("cancelRequests")(function* (
  runId: string,
  runtime: SessionRuntime,
): Effect.fn.Return<void, HarnessClosed | HarnessFailure, DurableHarness | CommitService> {
  const harness = yield* DurableHarness;
  const commit = yield* CommitService;
  const index = yield* Effect.orDie(harness.snapshot(RequestIndexDoc));
  const now = runtime.now();
  const keys = EffectArray.map(
    EffectArray.filter(
      index?.rows ?? [],
      (row) => row.runId === runId && requestState(row, now) === "pending",
    ),
    (row) => row.key,
  );
  if (keys.length === 0) return;
  const committed = yield* Effect.scoped(
    Effect.gen(function* () {
      const signal = yield* Effect.abortSignal;
      const context = operationContext(signal);
      return yield* commit.commit(
        harness.commit,
        context,
        Effect.fnUntraced(function* (tx) {
          const records: RequestRecord[] = [];
          const next = yield* tx.doc(RequestIndexDoc);
          for (const key of keys) {
            const doc = yield* tx.doc(RequestDoc, key, { requestId: key });
            if (doc.status !== "pending") continue;
            doc.status = "cancelled";
            doc.reason = "stopped";
            const record = recordOf(doc);
            upsertRow(next, key, record);
            records.push(record);
          }
          return records;
        }),
      );
    }),
  );
  for (const record of committed) {
    runtime.log.write("info", "request.cancelled", {
      runId: record.runId,
      requestId: record.requestId,
    });
    yield* deliver(runtime, record.requestId, record);
  }
});

/**
 * One commit retires every decided request older than `PRUNE_AFTER_MS` and drops
 * its index row; a row without a record is dropped in the same commit. A live
 * runtime calls it once at start, so a session without the watcher still bounds
 * its store; a read-only viewer never calls it.
 */
export const pruneRequests = Effect.fn("pruneRequests")(function* (
  runtime: SessionRuntime,
): Effect.fn.Return<number, HarnessClosed | HarnessFailure, DurableHarness | CommitService> {
  const harness = yield* DurableHarness;
  const commit = yield* CommitService;
  const index = yield* Effect.orDie(harness.snapshot(RequestIndexDoc));
  const now = runtime.now();
  const stale: string[] = [];
  const missing: string[] = [];
  for (const row of index?.rows ?? []) {
    const record = yield* Effect.orDie(harness.snapshot(RequestDoc, row.key));
    if (record === undefined) {
      missing.push(row.key);
      continue;
    }
    const state = requestState(record, now);
    if (state !== "pending" && now - record.requestedAt > PRUNE_AFTER_MS) stale.push(row.key);
  }
  if (stale.length === 0 && missing.length === 0) return 0;
  const drop = new Set([...stale, ...missing]);
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const signal = yield* Effect.abortSignal;
      const context = operationContext(signal);
      return yield* commit.commit(
        harness.commit,
        context,
        Effect.fnUntraced(function* (tx) {
          const next = yield* tx.doc(RequestIndexDoc);
          next.rows = EffectArray.filter(next.rows, (row) => !drop.has(row.key));
          for (const key of stale) yield* tx.retireDoc(RequestDoc, key);
          return stale.length;
        }),
      );
    }),
  );
});

/**
 * The start-up sweep: prune, report the count, and never fail the session. A
 * failed sweep is one warning; the next start retries it.
 */
export const sweepRequests = Effect.fn("sweepRequests")(function* (
  runtime: SessionRuntime,
): Effect.fn.Return<void, never, DurableHarness | CommitService> {
  yield* pruneRequests(runtime).pipe(
    Effect.tap((pruned) =>
      Effect.sync(() => {
        if (pruned > 0) runtime.log.write("info", "requests.pruned", { retired: pruned });
      }),
    ),
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        runtime.log.write("warn", "requests.prune_failed", errorFields(cause.pipe(Cause.squash)));
      }),
    ),
  );
});
