/* oxlint-disable effecttsgo/async-function, effecttsgo/new-promise, effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-record -- a document double standing in for the Promise-shaped host API */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
  Harness,
  JsonObject,
  Observer,
  SignalResult,
  WatchCall,
} from "@earendil-works/pi-durable";
import type { Message } from "@earendil-works/pi-ai";
import type { SessionRuntime } from "../src/runtime/session.ts";
import type { RetryPolicy } from "../src/runtime/retry.ts";
import { nullLogSink, type LogSink } from "../src/runtime/log.ts";
import { DurableHarness } from "../src/runtime/harness.ts";
import { CommitService } from "../src/runtime/commit.ts";
import { Layer } from "effect";
import type { Timers } from "../src/runtime/clock.ts";
import { Effect } from "effect";
import { makeSettleSignal } from "../src/domain/settlement.ts";

/** The token shape the double reads: the address and, for a family, its key. */
interface DocToken {
  readonly definition: {
    readonly kind: string;
    readonly scope?: string;
    readonly family?: true;
    initial(seed?: never): Record<string, unknown>;
  };
}

export interface FakeDocRuntime {
  readonly runtime: SessionRuntime;
  readonly timers: Timers;
  /** Every armed timer delay, in arm order, including the ones already fired. */
  readonly delays: () => readonly number[];
  /** Fires every armed callback with this delay once. */
  readonly fireDelay: (delay: number) => void;
  /** Replaces a document and notifies its observer, as a commit does. */
  readonly commitDoc: (address: string, value: Record<string, unknown>) => void;
  /** Replaces a document without notifying its observer: a lost push. */
  readonly setDoc: (address: string, value: Record<string, unknown>) => void;
  readonly removeDoc: (address: string) => void;
  /** The double's copy of one address, for an assertion after a write. */
  readonly doc: (address: string) => unknown;
  /** Ends one attached address once, as a retirement does. */
  readonly endDoc: (address: string) => void;
  readonly attaches: readonly string[];
  readonly detaches: readonly string[];
  /** The attached addresses, in attach order. */
  readonly attached: () => readonly string[];
  /** Every observer advance the double delivered. */
  readonly advances: () => number;
  /** Every retry policy the double was given, in call order. */
  readonly retries: () => readonly RetryPolicy[];
  /** Every durable signal the double was handed, in call order. */
  readonly signals: () => readonly { readonly taskId: number; readonly key: string }[];
  /** The two graph services over this double: a wait and a delivery run against it. */
  readonly services: Layer.Layer<DurableHarness | CommitService>;
}

/** A family key or a conversation id is part of an address; a session document has no key. */
const keyOf = (token: DocToken, key: string | number | undefined): string | undefined =>
  token.definition.family === true || token.definition.scope === "conversation"
    ? String(key)
    : undefined;

/** The address a token and its optional key name in the double. */
export const docAddress = (token: DocToken, key?: string | number): string => {
  const resolved = keyOf(token, key);
  return resolved === undefined ? token.definition.kind : `${token.definition.kind}:${resolved}`;
};

/**
 * A runtime double for push-based reads: one document store, one observer per
 * address, and a timer source a test fires by delay. It opens no harness.
 */
export const fakeDocRuntime = (
  options: {
    readonly now?: () => number;
    readonly docs?: Readonly<Record<string, Record<string, unknown>>>;
    readonly conversations?: Readonly<Record<number, { readonly messages: readonly Message[] }>>;
    readonly log?: LogSink;
    /** What `harness.signal` answers; `delivered` unless a test proves a repeat. */
    readonly signalResult?: SignalResult;
  } = {},
): FakeDocRuntime => {
  const signalCalls: { taskId: number; key: string }[] = [];
  const store = new Map<string, Record<string, unknown>>(Object.entries(options.docs ?? {}));
  const observers = new Map<string, Observer<Readonly<JsonObject>>>();
  const observes = new Map<string, DocToken>();
  const attaches: string[] = [];
  const detaches: string[] = [];
  let advances = 0;

  const armed = new Map<number, { readonly callback: () => void; readonly delay: number }>();
  const delayLog: number[] = [];
  let nextHandle = 1;
  const timers: Timers = {
    setTimeout: (callback, delay) => {
      const handle = nextHandle;
      nextHandle += 1;
      armed.set(handle, { callback, delay });
      delayLog.push(delay);
      return handle;
    },
    clearTimeout: (handle) => {
      armed.delete(handle as number);
    },
  };

  const snapshot = async <T>(token: DocToken, key?: string | number): Promise<T | undefined> =>
    store.get(docAddress(token, key)) as T | undefined;

  const observe = (
    token: DocToken,
    key: string | number | undefined,
    observer: Observer<Readonly<JsonObject>>,
  ): { readonly value: Readonly<JsonObject>; readonly detach: () => void } | undefined => {
    const address = docAddress(token, key);
    const value = store.get(address) as Readonly<JsonObject> | undefined;
    if (value === undefined) return undefined;
    observers.set(address, observer);
    observes.set(address, token);
    attaches.push(address);
    return {
      value,
      detach: () => {
        if (!observers.delete(address)) return;
        observes.delete(address);
        detaches.push(address);
      },
    };
  };

  const harness = {
    conversation: async (id: number) => {
      const found = options.conversations?.[Number(id)];
      return found === undefined
        ? undefined
        : { context: async () => ({ messages: found.messages }) };
    },
    /** The read path `DurableHarness.make` calls: a session doc, a family key or a conversation id. */
    snapshot: async (
      token: DocToken,
      keyOrContext?: string | number | object,
      _context?: object,
    ) => {
      const keyed = token.definition.family === true || token.definition.scope === "conversation";
      const key = keyed ? (keyOrContext as string | number) : undefined;
      return snapshot(token, key);
    },
    observeDoc: async (
      token: DocToken,
      keyOrObserver: string | number | Observer<Readonly<JsonObject>>,
      observerOrContext: Observer<Readonly<JsonObject>> | object,
    ) => {
      const keyed = token.definition.family === true || token.definition.scope === "conversation";
      return keyed
        ? observe(
            token,
            keyOrObserver as string | number,
            observerOrContext as Observer<Readonly<JsonObject>>,
          )
        : observe(token, undefined, keyOrObserver as Observer<Readonly<JsonObject>>);
    },
    waitForTask: () => new Promise<never>(() => {}),
    signal: async (taskId: number, _token: unknown, key: string) => {
      signalCalls.push({ taskId: Number(taskId), key });
      return options.signalResult ?? "delivered";
    },
    commit: async (
      change: (tx: {
        doc: (
          token: DocToken,
          keyOrSeed?: string | number | Record<string, unknown>,
          seed?: Record<string, unknown>,
        ) => Promise<Record<string, unknown>>;
      }) => unknown,
      _context?: object,
    ): Promise<unknown> => {
      const touched = new Map<string, Record<string, unknown>>();
      const tx = {
        doc: async (
          token: DocToken,
          keyOrSeed?: string | number | Record<string, unknown>,
          seed?: Record<string, unknown>,
        ): Promise<Record<string, unknown>> => {
          const keyed =
            token.definition.family === true || token.definition.scope === "conversation";
          const key = keyed ? (keyOrSeed as string | number) : undefined;
          const theSeed = keyed ? seed : (keyOrSeed as Record<string, unknown> | undefined);
          const address = docAddress(token, key);
          const existing = touched.get(address) ?? store.get(address);
          const value =
            existing !== undefined
              ? { ...existing }
              : { ...token.definition.initial(theSeed as never) };
          touched.set(address, value);
          return value;
        },
      };
      const result = await change(tx);
      for (const [address, value] of touched) {
        store.set(address, value);
        notify(address);
      }
      return result;
    },
  };

  const run = <A>(
    operation: (context: typeof BACKGROUND_CONTEXT) => Promise<A>,
    signal?: AbortSignal,
  ): Promise<A> =>
    new Promise<A>((resolve, reject) => {
      if (signal?.aborted === true) {
        reject(new Error("aborted"));
        return;
      }
      signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      Promise.resolve(operation(BACKGROUND_CONTEXT)).then(resolve, reject);
    });

  const settle = makeSettleSignal();
  const retries: RetryPolicy[] = [];
  // The double retries without waiting: a test proves a policy crossed the
  // seam, and `retry.test.ts` proves the policy's timing on a test clock.
  const retry = async <A>(operation: () => Promise<A>, policy: RetryPolicy): Promise<A> => {
    retries.push(policy);
    let last: unknown;
    for (let attempt = 1; attempt <= Math.max(1, policy.attempts); attempt += 1) {
      try {
        return await operation();
      } catch (error) {
        last = error;
      }
    }
    throw last;
  };
  const runtime = {
    snapshot,
    // `DurableHarness.make` crosses the runtime's bridge; this double runs the operation in place.
    bridge: {
      call: (operation: (context: typeof BACKGROUND_CONTEXT) => Promise<unknown>) =>
        Effect.promise(() => operation(BACKGROUND_CONTEXT)),
      closed: Effect.undefined,
    },
    settle,
    now: options.now ?? (() => 0),
    log: options.log ?? nullLogSink,
    timers,
    state: { kind: "ready" },
    onState: () => () => {},
    run,
    retry,
    harness,
  } as unknown as SessionRuntime;

  const notify = (address: string): void => {
    const observer = observers.get(address);
    const value = store.get(address);
    if (observer === undefined || value === undefined) return;
    advances += 1;
    observer.advance(
      { kind: "value", value } as WatchCall<Readonly<JsonObject>>,
      BACKGROUND_CONTEXT,
    );
  };

  return {
    runtime,
    timers,
    delays: () => [...delayLog],
    fireDelay: (delay) => {
      const due = [...armed].filter(([, entry]) => entry.delay === delay);
      for (const [handle, entry] of due) {
        armed.delete(handle);
        entry.callback();
      }
    },
    commitDoc: (address, value) => {
      store.set(address, value);
      notify(address);
    },
    setDoc: (address, value) => {
      store.set(address, value);
    },
    removeDoc: (address) => {
      store.delete(address);
      observers.delete(address);
    },
    doc: (address) => store.get(address),
    endDoc: (address) => {
      const observer = observers.get(address);
      if (observer === undefined) return;
      observers.delete(address);
      observes.delete(address);
      observer.end({ kind: "ended" });
    },
    attaches,
    detaches,
    attached: () => [...observers.keys()],
    advances: () => advances,
    retries: () => [...retries],
    signals: () => [...signalCalls],
    services: Layer.merge(
      Layer.succeed(
        DurableHarness,
        // The double's own harness object: the members `DurableHarness` reads are the ones here.
        DurableHarness.make(harness as unknown as Harness, runtime.bridge),
      ),
      Layer.succeed(CommitService, CommitService.make(runtime.bridge)),
    ),
  };
};
