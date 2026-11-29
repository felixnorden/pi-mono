import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonObject, Observer, WatchCall, WatchEnd } from "@earendil-works/pi-durable";
import type { SessionRuntime } from "../src/runtime/session.ts";
import { nullLogSink, type LogSink } from "../src/runtime/log.ts";
import type { Timers } from "../src/runtime/timers.ts";

/** The token shape the double reads: the address and, for a family, its key. */
interface DocToken {
  readonly definition: {
    readonly kind: string;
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
}

/** The address a token and its optional key name in the double. */
export const docAddress = (token: DocToken, key?: string): string =>
  token.definition.family === true
    ? `${token.definition.kind}:${key ?? ""}`
    : token.definition.kind;

/**
 * A runtime double for push-based reads: one document store, one observer per
 * address, and a timer source a test fires by delay. It opens no harness.
 */
export const fakeDocRuntime = (
  options: {
    readonly now?: () => number;
    readonly docs?: Readonly<Record<string, Record<string, unknown>>>;
    readonly log?: LogSink;
  } = {},
): FakeDocRuntime => {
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

  const snapshot = async <T>(token: DocToken, key?: string): Promise<T | undefined> =>
    store.get(docAddress(token, key)) as T | undefined;

  const observe = (
    token: DocToken,
    key: string | undefined,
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
    observeDoc: async (
      token: DocToken,
      keyOrObserver: string | Observer<Readonly<JsonObject>>,
      observerOrContext: Observer<Readonly<JsonObject>> | object,
    ) => {
      const family = token.definition.family === true;
      return family
        ? observe(
            token,
            keyOrObserver as string,
            observerOrContext as Observer<Readonly<JsonObject>>,
          )
        : observe(token, undefined, keyOrObserver as Observer<Readonly<JsonObject>>);
    },
    waitForTask: () => new Promise<never>(() => {}),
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

  const runtime = {
    snapshot,
    now: options.now ?? (() => 0),
    log: options.log ?? nullLogSink,
    timers,
    state: { kind: "ready" },
    onState: () => () => {},
    run,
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
      observer.end({ kind: "ended" } as WatchEnd);
    },
    attaches,
    detaches,
    attached: () => [...observers.keys()],
    advances: () => advances,
  };
};
