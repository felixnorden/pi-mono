import type { JsonValue } from "@earendil-works/chord/json";
import type {
  ConversationDocToken,
  ConversationId,
  JsonObject,
  SessionDocFamilyToken,
  SessionDocToken,
  Tx,
} from "@earendil-works/pi-durable";
import { Array as EffectArray, Effect, Layer, Predicate } from "effect";
import { DurableBridge, type HarnessClosed, type HarnessFailure } from "../src/runtime/bridge.ts";
import { DurableHarness } from "../src/runtime/harness.ts";
import { SessionCore } from "../src/runtime/handle.ts";
import type { SessionRuntime } from "../src/runtime/session.ts";

export interface SnapshotRead {
  /** The document kind, for example `delegates.run`. */
  readonly kind: string;
  /** The family key, when the read names one. */
  readonly key?: string;
}

type HarnessError = HarnessClosed | HarnessFailure;

const isConversationToken = <T extends JsonObject>(
  token: SessionDocToken<T> | SessionDocFamilyToken<T, JsonValue> | ConversationDocToken<T>,
): token is ConversationDocToken<T> => token.definition.scope === "conversation";

const isSessionFamilyToken = <T extends JsonObject, I extends JsonValue>(
  token: SessionDocToken<T> | SessionDocFamilyToken<T, I>,
): token is SessionDocFamilyToken<T, I> => "family" in token.definition;

/** Records one read by kind and, when a family names it, by key. */
const recordRead = (
  reads: SnapshotRead[],
  definition: { readonly kind: string },
  key?: string | number,
): void => {
  reads.push(typeof key === "string" ? { kind: definition.kind, key } : { kind: definition.kind });
};

/** The definition a document token carries, read without narrowing the caller's type. */
const definitionOf = (value: unknown): { readonly kind: string } | undefined => {
  if (!Predicate.isObject(value)) return undefined;
  const definition: unknown = Reflect.get(value, "definition");
  if (!Predicate.isObject(definition)) return undefined;
  const kind: unknown = Reflect.get(definition, "kind");
  return typeof kind === "string" ? { kind } : undefined;
};

/**
 * One proxy read: a method keeps its receiver, a value passes through. `Function.apply`
 * forwards the released overloads unchanged, so no cast reintroduces an `any`.
 */
const readMember = (target: object, property: PropertyKey): unknown => {
  const value: unknown = Reflect.get(target, property);
  return typeof value === "function"
    ? (...args: readonly unknown[]) => Reflect.apply(value, target, args)
    : value;
};

/** The released snapshot overloads, forwarded as one call. */
const callSnapshot = (target: object, args: readonly unknown[]): Promise<unknown> => {
  const snapshot: unknown = Reflect.get(target, "snapshot");
  return typeof snapshot === "function"
    ? Promise.resolve(Reflect.apply(snapshot, target, args))
    : Promise.reject(new Error("The double has no snapshot method."));
};

const countOf =
  (reads: readonly SnapshotRead[]) =>
  (kind: string, key?: string): number =>
    EffectArray.filter(
      reads,
      (read) => read.kind === kind && (key === undefined || read.key === key),
    ).length;

export interface CountingHarness {
  /** Replaces the graph's harness binding; built after `SessionCore` and the bridge. */
  readonly layer: Layer.Layer<DurableHarness, never, SessionCore | DurableBridge>;
  readonly reads: readonly SnapshotRead[];
  /** Reads of one kind, and of one key when given. */
  count(kind: string, key?: string): number;
}

/** A spy layer: records every snapshot kind and key, then delegates to the real service. */
export const countingHarness = (): CountingHarness => {
  const reads: SnapshotRead[] = [];
  const layer = Layer.effect(
    DurableHarness,
    Effect.gen(function* () {
      const core = yield* SessionCore;
      const bridge = yield* DurableBridge;
      const real = DurableHarness.make(core.harness, bridge);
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
        const definition = definitionOf(token);
        if (definition !== undefined) recordRead(reads, definition, keyOrConversation);
        if (isConversationToken(token)) {
          const conversationId =
            typeof keyOrConversation === "number" ? keyOrConversation : undefined;
          if (conversationId === undefined) {
            return Effect.die(
              new Error("A conversation document token needs its conversation id."),
            );
          }
          return real.snapshot(token, conversationId);
        }
        if (isSessionFamilyToken(token)) {
          if (typeof keyOrConversation !== "string") {
            return Effect.die(new Error("A family document token needs a key."));
          }
          return real.snapshot(token, keyOrConversation);
        }
        return real.snapshot(token);
      }
      return DurableHarness.of({ ...real, snapshot });
    }),
  );
  return { layer, reads, count: countOf(reads) };
};

export interface FailingCommitHarness {
  /** Replaces the graph's harness binding; built after `SessionCore` and the bridge. */
  readonly layer: Layer.Layer<DurableHarness, never, SessionCore | DurableBridge>;
}

/**
 * A stub layer: every read delegates to the real service and only `commit`
 * rejects, so a commit's typed channel is the thing under test.
 */
export const failingCommitHarness = (error: unknown = new Error("disk")): FailingCommitHarness => ({
  layer: Layer.effect(
    DurableHarness,
    Effect.gen(function* () {
      const core = yield* SessionCore;
      const bridge = yield* DurableBridge;
      const real = DurableHarness.make(core.harness, bridge);
      const commit: DurableHarness["Service"]["commit"] = () => Promise.reject(error);
      return DurableHarness.of({ ...real, commit });
    }),
  ),
});

/** The request id a run input carries, when the value has one. */
const requestIdOf = (input: unknown): string | undefined => {
  if (!Predicate.isObject(input) || !("requestId" in input)) return undefined;
  return typeof input.requestId === "string" ? input.requestId : undefined;
};

/** The released transaction with one call counted: the task a claim creates. */
const countedTx = (tx: Tx, record: (requestId: string | undefined) => void): Tx =>
  new Proxy(tx, {
    get(target, property) {
      if (property === "createTask") {
        const createTask: Tx["createTask"] = (task, input, options) => {
          record(requestIdOf(input));
          return target.createTask(task, input, options);
        };
        return createTask;
      }
      return readMember(target, property);
    },
  });

export interface CountingCommitRuntime<R extends SessionRuntime> {
  /** The same session, with only its borrowed committer replaced. */
  readonly runtime: R;
  /** Commits that created a task, by the request id they carried, in commit order. */
  readonly claims: readonly string[];
  /** Claims that created a task for one request. */
  count(requestId: string): number;
}

/**
 * A runtime whose borrowed committer is counted, for a fixture that drives a
 * claim: `claimSingle` passes `runtime.harness.commit`, so the recording sits on
 * the runtime value the caller holds, not on a service the graph builds.
 *
 * A commit counts as a claim only when its transaction created a task, so the
 * claim that made the run counts once and a claim that reused one does not.
 */
export const countingCommitRuntime = <R extends SessionRuntime>(
  runtime: R,
): CountingCommitRuntime<R> => {
  const claims: string[] = [];
  const commit: DurableHarness["Service"]["commit"] = (change, context, options) =>
    runtime.harness.commit(
      (tx) =>
        Promise.resolve(
          change(
            countedTx(tx, (requestId) => {
              if (requestId !== undefined) claims.push(requestId);
            }),
          ),
        ),
      context,
      options,
    );
  const harness = new Proxy(runtime.harness, {
    get(target, property) {
      if (property === "commit") return commit;
      return readMember(target, property);
    },
  });
  const proxied = new Proxy(runtime, {
    get(target, property) {
      if (property === "harness") return harness;
      return readMember(target, property);
    },
  });
  return {
    runtime: proxied,
    claims,
    count: (requestId) => EffectArray.filter(claims, (claimed) => claimed === requestId).length,
  };
};

export interface CountingRuntime {
  readonly runtime: SessionRuntime;
  readonly reads: readonly SnapshotRead[];
  /** Reads of one kind, and of one key when given. */
  count(kind: string, key?: string): number;
}

/**
 * A runtime whose harness and promise accessor record every snapshot read, for
 * the fixtures that drive promise-land production code (a tool, the inspector,
 * a control action). It cannot use the spy layer: those crossings build the
 * service from the runtime's own `harness` and `bridge`, so the recording sits
 * on the runtime value they read.
 */
export const countingRuntime = (runtime: SessionRuntime): CountingRuntime => {
  const reads: SnapshotRead[] = [];
  const harness = new Proxy(runtime.harness, {
    get(target, property) {
      if (property === "snapshot") {
        return (...args: readonly unknown[]) => {
          const definition = definitionOf(args[0]);
          if (definition !== undefined) {
            recordRead(reads, definition, typeof args[1] === "string" ? args[1] : undefined);
          }
          return callSnapshot(target, args);
        };
      }
      return readMember(target, property);
    },
  });
  const proxied = new Proxy(runtime, {
    get(target, property) {
      if (property === "harness") return harness;
      if (property === "snapshot") {
        return (token: unknown, key?: unknown) => {
          const definition = definitionOf(token);
          if (definition !== undefined) {
            recordRead(
              reads,
              definition,
              typeof key === "string" || typeof key === "number" ? key : undefined,
            );
          }
          return callSnapshot(target, [token, key]);
        };
      }
      return readMember(target, property);
    },
  });
  return { runtime: proxied, reads, count: countOf(reads) };
};

export interface CountingLayer {
  /** Constructions so far: a count, never a duration. */
  builds: number;
}

/** Wraps a layer and counts its construction. */
export const countingLayer = <A, E, R>(
  layer: Layer.Layer<A, E, R>,
  counter: CountingLayer,
): Layer.Layer<A, E, R> =>
  Layer.tap(layer, () =>
    Effect.sync(() => {
      counter.builds += 1;
    }),
  );
