/* oxlint-disable effecttsgo/async-function -- imports no Effect module, so the Effect-native form is unavailable */
import type { JsonValue } from "@earendil-works/chord/json";
import type {
  JsonObject,
  Observer,
  SessionDocFamilyToken,
  SessionDocToken,
  TaskGraph,
  WatchCall,
  WatchEnd,
} from "@earendil-works/pi-durable";
import type { RunActivity } from "../presentation/activity.ts";
import type { SessionRuntime } from "./session.ts";

/**
 * What a consumer sees: a value per change, and one end. The harness's five
 * end kinds fold to two here — `ended | stopped | aborted` are a retirement,
 * `failed | listener_error` are a failure — because the consumer only asks
 * "is this address gone, and do I retry or not".
 */
export interface DocSink<T> {
  readonly advance: (value: Readonly<T>) => void;
  readonly end: (kind: DocEndKind, reason?: string) => void;
}

export type DocEndKind = "ended" | "failed";

/** How to detach one attached observation. Idempotent. */
export type Detach = () => void;

/**
 * The observation boundary the live owner consumes. Addresses are the owner's
 * names (`index:runs`, `run:<id>`, `gate:<run>:<gate>`, `graph:tasks`,
 * `live:<conversation>`); the real seam maps each to a durable token.
 */
export interface ObservationSeam {
  observeSessionDoc<T extends JsonObject>(
    address: string,
    token: SessionDocToken<T>,
    sink: DocSink<T>,
  ): Promise<Detach | undefined>;
  observeFamilyDoc<T extends JsonObject, I extends JsonValue>(
    address: string,
    token: SessionDocFamilyToken<T, I>,
    key: string,
    sink: DocSink<T>,
  ): Promise<Detach | undefined>;
  observeTaskGraph(address: string, sink: DocSink<TaskGraph>): Promise<Detach>;
  watchActivity(
    address: string,
    conversationId: number,
    onActivity: (activity: RunActivity) => void,
    onEnd?: (kind: DocEndKind, reason?: string) => void,
  ): Promise<Detach>;
}

/** The fold table, shared by every observation in the package. */
export const endOf = (end: WatchEnd): { readonly kind: DocEndKind; readonly reason?: string } =>
  end.kind === "failed" || end.kind === "listener_error"
    ? {
        kind: "failed",
        reason: end.error instanceof Error ? end.error.message : String(end.error),
      }
    : { kind: "ended" };

/**
 * The one observer every helper wraps its sink in. `advance` records and
 * returns: it may not await, may not call a Session API, and must not throw.
 */
export const sinkObserver = <T>(sink: DocSink<T>): Observer<Readonly<T>> => ({
  advance(call: WatchCall<Readonly<T>>) {
    if (call.kind !== "value") return;
    sink.advance(call.value);
  },
  end(end: WatchEnd) {
    const folded = endOf(end);
    sink.end(folded.kind, folded.reason);
  },
});

/**
 * Observe one session-scoped document. `undefined` when the address is absent,
 * which the caller treats as a request it retries on its next fold. The sink
 * sees the value at attach, then one value per change at that address.
 */
export const observeSessionDoc = async <T extends JsonObject>(
  runtime: SessionRuntime,
  token: SessionDocToken<T>,
  sink: DocSink<T>,
): Promise<Detach | undefined> => {
  let advanced = false;
  const observer = sinkObserver<T>({
    advance: (value) => {
      advanced = true;
      sink.advance(value);
    },
    end: (kind, reason) => sink.end(kind, reason),
  });
  const observation = await runtime.run((context) =>
    runtime.harness.observeDoc(token, observer, context),
  );
  if (observation === undefined) return undefined;
  if (!advanced) sink.advance(observation.value);
  return () => observation.detach();
};

/** Observe one session-family document by key. `undefined` when the address is absent. */
export const observeFamilyDoc = async <T extends JsonObject, I extends JsonValue>(
  runtime: SessionRuntime,
  token: SessionDocFamilyToken<T, I>,
  key: string,
  sink: DocSink<T>,
): Promise<Detach | undefined> => {
  let advanced = false;
  const observer = sinkObserver<T>({
    advance: (value) => {
      advanced = true;
      sink.advance(value);
    },
    end: (kind, reason) => sink.end(kind, reason),
  });
  const observation = await runtime.run((context) =>
    runtime.harness.observeDoc(token, key, observer, context),
  );
  if (observation === undefined) return undefined;
  if (!advanced) sink.advance(observation.value);
  return () => observation.detach();
};

/**
 * Observe the session's task graph. Never absent: one attachment covers every
 * live task, and it publishes only the nodes a commit changed.
 */
export const observeTaskGraph = async (
  runtime: SessionRuntime,
  sink: DocSink<TaskGraph>,
): Promise<Detach> => {
  let advanced = false;
  const observer = sinkObserver<TaskGraph>({
    advance: (value) => {
      advanced = true;
      sink.advance(value);
    },
    end: (kind, reason) => sink.end(kind, reason),
  });
  const observation = await runtime.run((context) =>
    runtime.harness.observeTaskGraph(observer, context),
  );
  if (!advanced) sink.advance(observation.value);
  return () => observation.detach();
};
