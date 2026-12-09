import type { JsonValue } from "@earendil-works/chord/json";
import type {
  ConversationDocToken,
  ConversationId,
  ConversationRecord,
  Harness,
  HarnessInspection,
  JsonObject,
  SessionDocFamilyToken,
  SessionDocToken,
  SettledTask,
  SignalResult,
  SignalToken,
  TaskId,
  TaskRecord,
} from "@earendil-works/pi-durable";
import { Context as EffectContext, Effect, Layer } from "effect";
import { DurableBridge, type HarnessClosed, type HarnessFailure } from "./bridge.ts";

type HarnessError = HarnessClosed | HarnessFailure;

const isConversationToken = <T extends JsonObject>(
  token: SessionDocToken<T> | SessionDocFamilyToken<T, JsonValue> | ConversationDocToken<T>,
): token is ConversationDocToken<T> => token.definition.scope === "conversation";

const isSessionFamilyToken = <T extends JsonObject, I extends JsonValue>(
  token: SessionDocToken<T> | SessionDocFamilyToken<T, I>,
): token is SessionDocFamilyToken<T, I> => "family" in token.definition;

/**
 * The read half of the harness port, plus the borrowed committer. Every member
 * crosses `DurableBridge`, so it carries the bridge's abort signal, its
 * interruption and its `HarnessClosed | HarnessFailure` channel; nothing here
 * mints a promise of its own.
 *
 * `commit` is the released committer itself, carried as a delegating closure.
 * `Harness.commit` reads private fields through `this`, so a site must never
 * extract the member: pass the value and call `harness.commit(...)`.
 */
export class DurableHarness extends EffectContext.Service<
  DurableHarness,
  {
    readonly snapshot: {
      <T extends JsonObject>(
        token: SessionDocToken<T>,
      ): Effect.Effect<Readonly<T> | undefined, HarnessError>;
      <T extends JsonObject, I extends JsonValue>(
        token: SessionDocFamilyToken<T, I>,
        key: string,
      ): Effect.Effect<Readonly<T> | undefined, HarnessError>;
      <T extends JsonObject>(
        token: ConversationDocToken<T>,
        conversationId: ConversationId,
      ): Effect.Effect<Readonly<T> | undefined, HarnessError>;
    };
    readonly getTask: <R>(
      id: TaskId<R>,
    ) => Effect.Effect<TaskRecord<JsonValue, JsonValue, R> | undefined, HarnessError>;
    readonly conversation: (
      id: ConversationId,
    ) => Effect.Effect<ConversationRecord | undefined, HarnessError>;
    readonly abortTask: (id: TaskId) => Effect.Effect<void, HarnessError>;
    readonly signal: <T>(
      taskId: TaskId,
      token: SignalToken<T>,
      key: string,
      value: T,
    ) => Effect.Effect<SignalResult, HarnessError>;
    readonly waitForTask: <R>(id: TaskId<R>) => Effect.Effect<SettledTask<R>, HarnessError>;
    readonly inspect: Effect.Effect<HarnessInspection, HarnessError>;
    /** The released committer, carried as a delegating closure — never an extracted member. */
    readonly commit: Harness["commit"];
  }
>()("@ftrdotdev/pi-delegates/runtime/harness/DurableHarness") {
  /** The service over one opened harness; the bridge is the layer's own requirement. */
  static layer(harness: Harness): Layer.Layer<DurableHarness, never, DurableBridge> {
    return Layer.effect(
      DurableHarness,
      Effect.map(DurableBridge, (bridge) => DurableHarness.make(harness, bridge)),
    );
  }

  static make(harness: Harness, bridge: DurableBridge["Service"]): DurableHarness["Service"] {
    function snapshot<T extends JsonObject>(
      token: SessionDocToken<T>,
    ): Effect.Effect<Readonly<T> | undefined, HarnessError>;
    function snapshot<T extends JsonObject, I extends JsonValue>(
      token: SessionDocFamilyToken<T, I>,
      key: string,
    ): Effect.Effect<Readonly<T> | undefined, HarnessError>;
    function snapshot<T extends JsonObject>(
      token: ConversationDocToken<T>,
      conversationId: ConversationId,
    ): Effect.Effect<Readonly<T> | undefined, HarnessError>;
    function snapshot<T extends JsonObject, I extends JsonValue>(
      token: SessionDocToken<T> | SessionDocFamilyToken<T, I> | ConversationDocToken<T>,
      keyOrConversation?: string | ConversationId,
    ): Effect.Effect<Readonly<T> | undefined, HarnessError> {
      if (isConversationToken(token)) {
        const conversationId =
          typeof keyOrConversation === "number" ? keyOrConversation : undefined;
        if (conversationId === undefined) {
          return Effect.die(new Error("A conversation document token needs its conversation id."));
        }
        const conversationToken = token;
        return bridge
          .call((context) => harness.snapshot(conversationToken, conversationId, context))
          .pipe(Effect.withSpan("DurableHarness.snapshot"));
      }
      if (isSessionFamilyToken(token)) {
        if (typeof keyOrConversation !== "string") {
          return Effect.die(new Error("A family document token needs a key."));
        }
        const key = keyOrConversation;
        const family = token;
        return bridge
          .call((context) => harness.snapshot(family, key, context))
          .pipe(Effect.withSpan("DurableHarness.snapshot"));
      }
      const doc = token;
      return bridge
        .call((context) => harness.snapshot(doc, context))
        .pipe(Effect.withSpan("DurableHarness.snapshot"));
    }

    const getTask = Effect.fn("DurableHarness.getTask")(function* <R>(
      id: TaskId<R>,
    ): Effect.fn.Return<TaskRecord<JsonValue, JsonValue, R> | undefined, HarnessError> {
      return yield* bridge.call((context) => harness.getTask(id, context));
    });

    const conversation = Effect.fn("DurableHarness.conversation")(function* (
      id: ConversationId,
    ): Effect.fn.Return<ConversationRecord | undefined, HarnessError> {
      return yield* bridge.call((context) => harness.conversation(id, context));
    });

    const abortTask = Effect.fn("DurableHarness.abortTask")(function* (
      id: TaskId,
    ): Effect.fn.Return<void, HarnessError> {
      yield* bridge.call((context) => harness.abortTask(id, context));
    });

    const signal = Effect.fn("DurableHarness.signal")(function* <T>(
      taskId: TaskId,
      token: SignalToken<T>,
      key: string,
      value: T,
    ): Effect.fn.Return<SignalResult, HarnessError> {
      return yield* bridge.call((context) => harness.signal(taskId, token, key, value, context));
    });

    const waitForTask = Effect.fn("DurableHarness.waitForTask")(function* <R>(
      id: TaskId<R>,
    ): Effect.fn.Return<SettledTask<R>, HarnessError> {
      return yield* bridge.call((context) => harness.waitForTask(id, context));
    });

    const inspect: Effect.Effect<HarnessInspection, HarnessError> = bridge
      .call((context) => harness.inspect(context))
      .pipe(Effect.withSpan("DurableHarness.inspect"));

    // A plain arrow: no `async`, and no unbound-method report when the caller
    // passes it on as a value.
    const commit: Harness["commit"] = (change, context, options) =>
      harness.commit(change, context, options);

    return DurableHarness.of({
      snapshot,
      getTask,
      conversation,
      abortTask,
      signal,
      waitForTask,
      inspect,
      commit,
    });
  }
}
