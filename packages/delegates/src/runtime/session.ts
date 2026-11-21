import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  Harness,
  SessionFailed,
  type Conversation,
  type ConversationId,
  type JsonObject,
  type Report,
  type Registry,
  type SessionDocFamilyToken,
  type SessionDocToken,
  type SetTimer,
  type Storage,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Effect } from "effect";
import { join } from "node:path";
import { DurableBridge, type HarnessCalls } from "./bridge.ts";
import { operationContext } from "./context.ts";
import { readDelegatesConfig, type DelegatesConfig } from "./config.ts";
import { createDelegatesRegistry, type DelegatesTasks } from "./extensions.ts";
import { systemTimers, type Timers } from "./timers.ts";
import type { AdmissionHost } from "../domain/orchestration/admission.ts";

export interface SessionIdentity {
  readonly sessionId: string;
  readonly sessionDir: string;
  readonly cwd: string;
  readonly agentDir: string;
}

export type RuntimeState =
  | { readonly kind: "opening" }
  | { readonly kind: "ready" }
  | { readonly kind: "failing"; readonly reason: string }
  | { readonly kind: "closed"; readonly reason?: string };

export interface SessionRuntimeDeps {
  readonly identity: SessionIdentity;
  readonly models: Models;
  /** Overrides file-backed storage in tests. */
  readonly storage?: Storage;
  readonly config?: DelegatesConfig;
  readonly onReport?: (report: Report) => void;
  /** The one clock; default `Date.now`. */
  readonly now?: () => number;
  /** The one timer source; default `systemTimers`. */
  readonly timers?: Timers;
}

export interface SessionRuntime {
  readonly storePath: string;
  readonly sessionId: string;
  readonly harness: Harness;
  readonly root: Conversation;
  readonly bridge: DurableBridge["Service"];
  /** Every harness call crosses the bridge; domain errors stay outside it. */
  readonly run: <A>(operation: (context: Context) => Promise<A>) => Promise<A>;
  readonly config: DelegatesConfig;
  readonly registry: Registry;
  readonly tasks: DelegatesTasks;
  /** The clock the domain reads, shared with the harness. */
  readonly now: () => number;
  /** The timer source the domain reads, shared with the harness. */
  readonly timers: Timers;
  readonly state: RuntimeState;
  readonly onState: (listener: (state: RuntimeState) => void) => () => void;
  snapshot<T extends JsonObject>(token: SessionDocToken<T>): Promise<Readonly<T> | undefined>;
  snapshot<T extends JsonObject, I extends JsonValue>(
    token: SessionDocFamilyToken<T, I>,
    key: string,
  ): Promise<Readonly<T> | undefined>;
  close(): Promise<void>;
}

export type ReadOnlyRuntime = {
  readonly harness: Harness;
  readonly snapshot: <T extends JsonObject>(
    token: SessionDocToken<T>,
  ) => Promise<Readonly<T> | undefined>;
  readonly close: () => Promise<void>;
};

export const storePathFor = (identity: SessionIdentity): string =>
  join(identity.sessionDir, `delegates-${identity.sessionId}.sqlite`);

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** The harness's timer seam, armed by the runtime's one timer source. */
const setTimerFrom =
  (timers: Timers): SetTimer =>
  (callback, delayMs) => {
    const handle = timers.setTimeout(callback, delayMs);
    return () => timers.clearTimeout(handle);
  };

/**
 * Derives the store path, reads `delegates.json`, installs the registry, opens
 * the harness, creates the empty root conversation, resumes interrupted work
 * and closes on failure.
 */
export async function openSessionRuntime(deps: SessionRuntimeDeps): Promise<SessionRuntime> {
  const storePath = storePathFor(deps.identity);
  const config = deps.config ?? readDelegatesConfig(deps.identity.agentDir);
  const storage = deps.storage ?? (await openNodeSqliteStorage(storePath));
  const now = deps.now ?? (() => Date.now());
  const timers = deps.timers ?? systemTimers;

  let state: RuntimeState = { kind: "opening" };
  const listeners = new Set<(state: RuntimeState) => void>();
  const setState = (next: RuntimeState): void => {
    state = next;
    for (const listener of listeners) listener(next);
  };

  const registryRef: {
    current?: { readonly registry: Registry; readonly tasks: DelegatesTasks };
  } = {};
  const harnessRef: { current?: Harness } = {};
  const admission: AdmissionHost = {
    inspect: () => {
      if (harnessRef.current === undefined) {
        return Promise.reject(new Error("the harness is not open"));
      }
      return harnessRef.current.inspect(BACKGROUND_CONTEXT);
    },
    caps: () => ({ laneCap: config.laneCap, sessionCeiling: config.sessionCeiling }),
    pollMs: 1000,
  };
  const installed = createDelegatesRegistry({ admission });
  registryRef.current = installed;
  const openHarness = async () => {
    let harness: Harness | undefined;
    try {
      harness = await Harness.open(
        storage,
        {
          models: deps.models,
          registry: installed.registry,
          now,
          setTimer: setTimerFrom(timers),
          onReport: (report) => {
            deps.onReport?.(report);
            if (report.kind === "storage_failed") {
              setState({ kind: "failing", reason: reasonOf(report.error) });
            }
          },
        },
        BACKGROUND_CONTEXT,
      );
      const root = await harness.root(BACKGROUND_CONTEXT, {
        agent: { extensions: [], tools: [] },
      });
      return { harness, root };
    } catch (error) {
      await (
        harness === undefined
          ? storage.close(BACKGROUND_CONTEXT)
          : harness.close(BACKGROUND_CONTEXT)
      ).catch(() => undefined);
      throw error;
    }
  };
  const { harness, root } = await openHarness();
  harnessRef.current = harness;

  const calls: HarnessCalls = {
    call: (operation, signal) => {
      if (state.kind === "failing" || state.kind === "closed") {
        return Promise.reject(new SessionFailed(new Error(state.reason ?? "the harness closed")));
      }
      return operation(operationContext(signal));
    },
  };
  const bridge = Effect.runSync(
    Effect.gen(function* () {
      return yield* DurableBridge;
    }).pipe(Effect.provide(DurableBridge.layer(calls))),
  );

  const run = <A>(operation: (context: Context) => Promise<A>): Promise<A> =>
    Effect.runPromise(bridge.call(operation));

  setState({ kind: "ready" });
  harness.resume();

  void harness.closed.then((end) => {
    const reason = end.kind === "failed" ? reasonOf(end.error) : undefined;
    if (state.kind !== "failing")
      setState({ kind: "closed", ...(reason === undefined ? {} : { reason }) });
    else setState({ kind: "closed", reason: state.reason });
  });

  const snapshot = <T extends JsonObject, I extends JsonValue>(
    token: SessionDocToken<T> | SessionDocFamilyToken<T, I>,
    key?: string,
  ): Promise<Readonly<T> | undefined> =>
    key === undefined
      ? run((context) => harness.snapshot(token as SessionDocToken<T>, context))
      : run((context) => harness.snapshot(token as SessionDocFamilyToken<T, I>, key, context));

  return {
    storePath,
    sessionId: deps.identity.sessionId,
    harness,
    root,
    bridge,
    run,
    config,
    registry: installed.registry,
    tasks: installed.tasks,
    now,
    timers,
    get state() {
      return state;
    },
    onState: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot,
    close: async () => {
      await harness.close(BACKGROUND_CONTEXT);
    },
  };
}

/** A viewer: opens an existing store read-only and exposes only reads. */
export async function openReadOnlyRuntime(options: {
  readonly storePath: string;
  readonly models: Models;
}): Promise<ReadOnlyRuntime> {
  const storage = await openNodeSqliteStorage(options.storePath);
  const harness = await Harness.open(
    storage,
    {
      models: options.models,
      registry: createDelegatesRegistry({
        admission: {
          inspect: () => Promise.reject(new Error("a read-only viewer runs no task")),
          caps: () => ({ laneCap: 0, sessionCeiling: 0 }),
          pollMs: 1000,
        },
      }).registry,
      readOnly: true,
    },
    BACKGROUND_CONTEXT,
  );
  return {
    harness,
    snapshot: (token) => harness.snapshot(token, BACKGROUND_CONTEXT),
    close: async () => {
      await harness.close(BACKGROUND_CONTEXT);
    },
  };
}

/** A conversation id as the harness records it. */
export type { ConversationId };
