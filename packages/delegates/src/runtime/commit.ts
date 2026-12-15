import type { Context } from "@earendil-works/chord/context";
import type { Draft } from "@earendil-works/chord/delta";
import type { JsonValue } from "@earendil-works/chord/json";
import { configure } from "@earendil-works/pi-durable";
import type {
  AgentChange,
  CommitOptions,
  ConversationDocFamilyToken,
  ConversationDocToken,
  ConversationId,
  ConversationOwnership,
  ConversationQuery,
  ConversationRecord,
  Cursor,
  Entry,
  EntryDraft,
  EntryId,
  EntryQuery,
  EntryRecord,
  JsonObject,
  Page,
  SessionDocFamilyToken,
  SessionDocToken,
  SignalResult,
  SignalToken,
  SubmissionCreate,
  SubmissionId,
  SubmissionRecord,
  SubmissionSettlement,
  Task,
  TaskDocFamilyToken,
  TaskDocToken,
  TaskId,
  TaskOptions,
  TaskQuery,
  TaskRecord,
  Tx,
  TypedEntry,
  TypedEntryDraft,
} from "@earendil-works/pi-durable";
import { Context as EffectContext, Effect, Exit, Layer, Predicate } from "effect";
import { DurableBridge, HarnessClosed, HarnessFailure } from "./bridge.ts";

/**
 * The port's commit shape. `Harness.commit`, `ToolExecutionApi.commit` and
 * `TaskRuntime.commit` are the three receivers; `launch.ts`'s two closures wrap
 * them. A site passes the receiver, never a hoisted member.
 */
export type Committer = <T>(
  change: (tx: Tx) => T | Promise<T>,
  context: Context,
  options?: CommitOptions,
) => Promise<T>;

/**
 * The transaction half of the port. One value per commit, provided for the
 * callback and never a layer: a transaction outlives neither its commit nor
 * its call.
 *
 * A rejected `tx` call dies; it surfaces through the commit's own promise, so
 * `DurableBridge` classifies it once, inside `CommitServiceLayer`.
 */
export class TxService extends EffectContext.Service<
  TxService,
  {
    readonly conversation: (id: ConversationId) => Effect.Effect<ConversationRecord | undefined>;
    readonly entry: {
      (id: EntryId): Effect.Effect<EntryRecord | undefined>;
      <D extends JsonValue>(token: Entry<D>, id: EntryId): Effect.Effect<TypedEntry<D> | undefined>;
    };
    readonly task: (
      id: TaskId,
    ) => Effect.Effect<TaskRecord<JsonValue, JsonValue, JsonValue> | undefined>;
    readonly scanConversations: (
      query: ConversationQuery,
      limit: number,
      cursor?: Cursor,
    ) => Effect.Effect<Page<ConversationRecord, Cursor>>;
    readonly scanEntries: (
      query: EntryQuery,
      limit: number,
      cursor?: Cursor,
    ) => Effect.Effect<Page<EntryRecord, Cursor>>;
    readonly latestHeadMarker: (
      conversationId: ConversationId,
    ) => Effect.Effect<(EntryRecord & { readonly head: EntryId }) | undefined>;
    readonly latestEntryId: (conversationId: ConversationId) => Effect.Effect<EntryId | undefined>;
    readonly scanTasks: (
      query: TaskQuery,
      limit: number,
      cursor?: Cursor,
    ) => Effect.Effect<Page<TaskRecord<JsonValue, JsonValue, JsonValue>, Cursor>>;
    readonly submission: (id: SubmissionId) => Effect.Effect<SubmissionRecord | undefined>;
    readonly submissionByRequest: (
      conversationId: ConversationId,
      requestId: string,
    ) => Effect.Effect<SubmissionRecord | undefined>;
    readonly createConversation: (options: {
      readonly ownership: ConversationOwnership;
    }) => Effect.Effect<ConversationRecord>;
    /**
     * The port's `configure(tx, conversationId, change)` helper, which needs the
     * transaction of its commit. A member, not a raw escape hatch: the helper is
     * promise-shaped and takes the transaction, which is exactly what this value
     * wraps for the call, so a site that configures writes through the same
     * transaction it has been handed instead of reaching for a raw `Tx`.
     */
    readonly configure: (
      conversationId: ConversationId,
      change: AgentChange,
    ) => Effect.Effect<void>;
    /** A history fork at one concrete visible entry with explicitly selected ownership. */
    readonly forkConversation: (
      parentConversationId: ConversationId,
      at: EntryId,
      options: { readonly ownership: ConversationOwnership },
    ) => Effect.Effect<ConversationRecord>;
    readonly appendEntry: {
      (conversationId: ConversationId, value: EntryDraft): Effect.Effect<EntryRecord>;
      <D extends JsonValue>(
        token: Entry<D>,
        conversationId: ConversationId,
        value: TypedEntryDraft<NoInfer<D>>,
      ): Effect.Effect<TypedEntry<D>>;
    };
    readonly createTask: <I, S extends { phase: string }, R, H extends object>(
      task: Task<I, S, R, H>,
      input: I,
      options: TaskOptions,
    ) => Effect.Effect<TaskId<R>>;
    readonly createSubmission: (create: SubmissionCreate) => Effect.Effect<SubmissionRecord>;
    /** Synchronous on the port: it resolves against this transaction's records. */
    readonly settleSubmission: (id: SubmissionId, settlement: SubmissionSettlement) => void;
    readonly placeSubmission: (id: SubmissionId, entry: EntryId) => void;
    readonly signal: <T>(
      taskId: TaskId,
      token: SignalToken<T>,
      key: string,
      value: T,
    ) => Effect.Effect<SignalResult>;
    readonly doc: {
      <T extends JsonObject>(token: SessionDocToken<T>): Effect.Effect<Draft<T>>;
      <T extends JsonObject>(
        token: ConversationDocToken<T>,
        conversationId: ConversationId,
      ): Effect.Effect<Draft<T>>;
      <T extends JsonObject>(token: TaskDocToken<T>, taskId: TaskId): Effect.Effect<Draft<T>>;
      <T extends JsonObject, I extends JsonValue>(
        token: SessionDocFamilyToken<T, I>,
        key: string,
        seed: I,
      ): Effect.Effect<Draft<T>>;
      <T extends JsonObject, I extends JsonValue>(
        token: ConversationDocFamilyToken<T, I>,
        conversationId: ConversationId,
        key: string,
        seed: I,
      ): Effect.Effect<Draft<T>>;
      <T extends JsonObject, I extends JsonValue>(
        token: TaskDocFamilyToken<T, I>,
        taskId: TaskId,
        key: string,
        seed: I,
      ): Effect.Effect<Draft<T>>;
    };
    readonly retireDoc: {
      <T extends JsonObject>(token: SessionDocToken<T>): Effect.Effect<void>;
      <T extends JsonObject>(
        token: ConversationDocToken<T>,
        conversationId: ConversationId,
      ): Effect.Effect<void>;
      <T extends JsonObject>(token: TaskDocToken<T>, taskId: TaskId): Effect.Effect<void>;
      <T extends JsonObject, I extends JsonValue>(
        token: SessionDocFamilyToken<T, I>,
        key: string,
      ): Effect.Effect<void>;
      <T extends JsonObject, I extends JsonValue>(
        token: ConversationDocFamilyToken<T, I>,
        conversationId: ConversationId,
        key: string,
      ): Effect.Effect<void>;
      <T extends JsonObject, I extends JsonValue>(
        token: TaskDocFamilyToken<T, I>,
        taskId: TaskId,
        key: string,
      ): Effect.Effect<void>;
    };
  }
>()("@ftrdotdev/pi-delegates/runtime/commit/TxService") {}

/** Private: carries a callback's exit across the promise seam without wrapping it. */
const COMMIT_FAILURE: unique symbol = Symbol("CommitService.failure");

interface MarkedFailure {
  readonly [COMMIT_FAILURE]: Exit.Exit<unknown, unknown>;
}

const markOf = <A, E>(error: unknown): Exit.Exit<A, E> | undefined => {
  if (!Predicate.isObject(error) || !(COMMIT_FAILURE in error)) return undefined;
  const exit: unknown = error[COMMIT_FAILURE];
  return Exit.isExit(exit)
    ? // oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- the marker is written here with the callback's own exit; the promise seam erases its type parameters
      (exit as Exit.Exit<A, E>)
    : undefined;
};

/** A document call spreads the port's overloads; the public shape is the guard. */
type DocCall = (...args: readonly unknown[]) => Promise<Draft<JsonObject>>;
type RetireCall = (...args: readonly unknown[]) => Promise<void>;

const txService = (tx: Tx): TxService["Service"] => {
  function doc<T extends JsonObject>(token: SessionDocToken<T>): Effect.Effect<Draft<T>>;
  function doc<T extends JsonObject>(
    token: ConversationDocToken<T>,
    conversationId: ConversationId,
  ): Effect.Effect<Draft<T>>;
  function doc<T extends JsonObject>(
    token: TaskDocToken<T>,
    taskId: TaskId,
  ): Effect.Effect<Draft<T>>;
  function doc<T extends JsonObject, I extends JsonValue>(
    token: SessionDocFamilyToken<T, I>,
    key: string,
    seed: I,
  ): Effect.Effect<Draft<T>>;
  function doc<T extends JsonObject, I extends JsonValue>(
    token: ConversationDocFamilyToken<T, I>,
    conversationId: ConversationId,
    key: string,
    seed: I,
  ): Effect.Effect<Draft<T>>;
  function doc<T extends JsonObject, I extends JsonValue>(
    token: TaskDocFamilyToken<T, I>,
    taskId: TaskId,
    key: string,
    seed: I,
  ): Effect.Effect<Draft<T>>;
  function doc(...args: readonly unknown[]): Effect.Effect<Draft<JsonObject>> {
    return Effect.promise(() => (tx.doc as DocCall)(...args));
  }

  function retireDoc<T extends JsonObject>(token: SessionDocToken<T>): Effect.Effect<void>;
  function retireDoc<T extends JsonObject>(
    token: ConversationDocToken<T>,
    conversationId: ConversationId,
  ): Effect.Effect<void>;
  function retireDoc<T extends JsonObject>(
    token: TaskDocToken<T>,
    taskId: TaskId,
  ): Effect.Effect<void>;
  function retireDoc<T extends JsonObject, I extends JsonValue>(
    token: SessionDocFamilyToken<T, I>,
    key: string,
  ): Effect.Effect<void>;
  function retireDoc<T extends JsonObject, I extends JsonValue>(
    token: ConversationDocFamilyToken<T, I>,
    conversationId: ConversationId,
    key: string,
  ): Effect.Effect<void>;
  function retireDoc<T extends JsonObject, I extends JsonValue>(
    token: TaskDocFamilyToken<T, I>,
    taskId: TaskId,
    key: string,
  ): Effect.Effect<void>;
  function retireDoc(...args: readonly unknown[]): Effect.Effect<void> {
    return Effect.promise(() => (tx.retireDoc as RetireCall)(...args));
  }

  function entry(id: EntryId): Effect.Effect<EntryRecord | undefined>;
  function entry<D extends JsonValue>(
    token: Entry<D>,
    id: EntryId,
  ): Effect.Effect<TypedEntry<D> | undefined>;
  function entry(
    tokenOrId: EntryId | Entry<JsonValue>,
    id?: EntryId,
  ): Effect.Effect<EntryRecord | TypedEntry<JsonValue> | undefined> {
    if (id === undefined) {
      const only = tokenOrId as EntryId;
      return Effect.promise(() => tx.entry(only));
    }
    const token = tokenOrId as Entry<JsonValue>;
    return Effect.promise(() => tx.entry(token, id));
  }

  function appendEntry(
    conversationId: ConversationId,
    value: EntryDraft,
  ): Effect.Effect<EntryRecord>;
  function appendEntry<D extends JsonValue>(
    token: Entry<D>,
    conversationId: ConversationId,
    value: TypedEntryDraft<NoInfer<D>>,
  ): Effect.Effect<TypedEntry<D>>;
  function appendEntry(
    first: ConversationId | Entry<JsonValue>,
    second: ConversationId | EntryDraft,
    third?: TypedEntryDraft<JsonValue>,
  ): Effect.Effect<EntryRecord | TypedEntry<JsonValue>> {
    if (third === undefined) {
      const conversationId = first as ConversationId;
      const value = second as EntryDraft;
      return Effect.promise(() => tx.appendEntry(conversationId, value));
    }
    const token = first as Entry<JsonValue>;
    const conversationId = second as ConversationId;
    return Effect.promise(() => tx.appendEntry(token, conversationId, third));
  }

  return TxService.of({
    conversation: Effect.fn("TxService.conversation")((id: ConversationId) =>
      Effect.promise(() => tx.conversation(id)),
    ),
    entry,
    task: Effect.fn("TxService.task")((id: TaskId) => Effect.promise(() => tx.task(id))),
    scanConversations: Effect.fn("TxService.scanConversations")(
      (query: ConversationQuery, limit: number, cursor?: Cursor) =>
        Effect.promise(() => tx.scanConversations(query, limit, cursor)),
    ),
    scanEntries: Effect.fn("TxService.scanEntries")(
      (query: EntryQuery, limit: number, cursor?: Cursor) =>
        Effect.promise(() => tx.scanEntries(query, limit, cursor)),
    ),
    latestHeadMarker: Effect.fn("TxService.latestHeadMarker")((conversationId: ConversationId) =>
      Effect.promise(() => tx.latestHeadMarker(conversationId)),
    ),
    latestEntryId: Effect.fn("TxService.latestEntryId")((conversationId: ConversationId) =>
      Effect.promise(() => tx.latestEntryId(conversationId)),
    ),
    scanTasks: Effect.fn("TxService.scanTasks")(
      (query: TaskQuery, limit: number, cursor?: Cursor) =>
        Effect.promise(() => tx.scanTasks(query, limit, cursor)),
    ),
    submission: Effect.fn("TxService.submission")((id: SubmissionId) =>
      Effect.promise(() => tx.submission(id)),
    ),
    submissionByRequest: Effect.fn("TxService.submissionByRequest")(
      (conversationId: ConversationId, requestId: string) =>
        Effect.promise(() => tx.submissionByRequest(conversationId, requestId)),
    ),
    createConversation: Effect.fn("TxService.createConversation")(
      (options: { readonly ownership: ConversationOwnership }) =>
        Effect.promise(() => tx.createConversation(options)),
    ),
    configure: Effect.fn("TxService.configure")(
      (conversationId: ConversationId, change: AgentChange) =>
        Effect.promise(() => configure(tx, conversationId, change)),
    ),
    forkConversation: Effect.fn("TxService.forkConversation")(
      (
        parentConversationId: ConversationId,
        at: EntryId,
        options: { readonly ownership: ConversationOwnership },
      ) => Effect.promise(() => tx.forkConversation(parentConversationId, at, options)),
    ),
    appendEntry,
    createTask: Effect.fn("TxService.createTask")(
      <I, S extends { phase: string }, R, H extends object>(
        task: Task<I, S, R, H>,
        input: I,
        options: TaskOptions,
      ) => Effect.promise(() => tx.createTask(task, input, options)),
    ),
    createSubmission: Effect.fn("TxService.createSubmission")((create: SubmissionCreate) =>
      Effect.promise(() => tx.createSubmission(create)),
    ),
    settleSubmission: (id, settlement) => {
      tx.settleSubmission(id, settlement);
    },
    placeSubmission: (id, entry) => {
      tx.placeSubmission(id, entry);
    },
    signal: Effect.fn("TxService.signal")(
      <T>(taskId: TaskId, token: SignalToken<T>, key: string, value: T) =>
        Effect.promise(() => tx.signal(taskId, token, key, value)),
    ),
    doc,
    retireDoc,
  });
};

/**
 * One port commit per call. The transaction is provided for the callback and
 * never a layer, so two commits never share one `TxService`.
 *
 * Every commit crosses `DurableBridge` inside this layer, so it inherits the
 * bridge's abort signal and its closed-session guard. A callback's failure
 * carries its own exit through the private marker; the bridge classifies only a
 * committer's rejection, and the marker is unwrapped here, so a typed failure
 * stays the same value and a defect stays the same defect.
 */
export class CommitService extends EffectContext.Service<
  CommitService,
  {
    readonly commit: <A, E, R>(
      committer: Committer,
      context: Context,
      change: (tx: TxService["Service"]) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | HarnessClosed | HarnessFailure, Exclude<R, TxService>>;
  }
>()("@ftrdotdev/pi-delegates/runtime/commit/CommitService") {
  static make(bridge: DurableBridge["Service"]): CommitService["Service"] {
    const commit: CommitService["Service"]["commit"] = <A, E, R>(
      committer: Committer,
      context: Context,
      change: (tx: TxService["Service"]) => Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E | HarnessClosed | HarnessFailure, Exclude<R, TxService>> =>
      Effect.gen(function* () {
        const services = yield* Effect.context<Exclude<R, TxService>>();
        const attempt: Effect.Effect<A, HarnessClosed | HarnessFailure> = bridge.call(() =>
          committer((tx) => {
            const service = txService(tx);
            return Effect.runPromiseExitWith(services)(
              change(service).pipe(Effect.provideService(TxService, service)),
            ).then((exit) => {
              if (Exit.isSuccess(exit)) return exit.value;
              // The committer must see a rejection, or it stores a failed
              // change. The marker carries the callback's exit back to this layer.
              throw { [COMMIT_FAILURE]: exit } satisfies MarkedFailure;
            });
          }, context),
        );
        return yield* attempt.pipe(
          Effect.catchTag(
            "HarnessFailure",
            (failure): Effect.Effect<A, E | HarnessClosed | HarnessFailure> => {
              const exit = markOf<A, E>(failure.cause);
              return exit !== undefined && Exit.isFailure(exit)
                ? Effect.failCause(exit.cause)
                : Effect.fail(failure);
            },
          ),
        );
      });
    return CommitService.of({ commit });
  }
}

export const CommitServiceLayer: Layer.Layer<CommitService, never, DurableBridge> = Layer.effect(
  CommitService,
  DurableBridge.pipe(Effect.map((bridge) => CommitService.make(bridge))),
);
