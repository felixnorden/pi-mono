import { LiveDoc, type LiveState } from "@earendil-works/pi-durable";
import { Effect } from "effect";
import { listedRuns, RunDoc } from "../domain/run-records.ts";
import { conversationId as toConversationId } from "../domain/ids.ts";
import { errorFields, type LogSink } from "../runtime/log.ts";
import { DurableHarness } from "../runtime/harness.ts";
import type { SessionRuntime } from "../runtime/session.ts";

/** How often the observer looks for runs and child conversations it does not watch yet. */
export const RETRY_RECONCILE_MS = 1_000;

export interface RetryObserverDeps {
  readonly runtime: SessionRuntime;
  readonly log: LogSink;
}

export interface RetryObserverWatch {
  readonly close: () => Promise<void>;
}

/**
 * Counts each durable retry attempt on the run document and logs it once. It
 * observes the decision; it never makes one, and never aborts or resumes a run.
 * A retry is not a terminal fact, so the dedupe key lives in memory and the
 * count on the document survives a restart.
 */
export const startRetryObserver = (deps: RetryObserverDeps): RetryObserverWatch => {
  let closed = false;
  let armed: unknown;
  let chain: Promise<void> = Promise.resolve();
  const detaches = new Map<string, () => void>();
  const seen = new Set<string>();

  const log = (error: unknown): void => {
    deps.log.write("warn", "retry.observer_failed", errorFields(error));
  };

  const enqueue = (task: () => Promise<void>): Promise<void> => {
    chain = chain.then(task).catch(log);
    return chain;
  };

  const count = async (
    runId: string,
    attempt: number,
    at: number,
    detail: string,
  ): Promise<void> => {
    const key = `${runId}:${attempt}:${at}`;
    if (seen.has(key)) return;
    // A writer that must not invent a document snapshots first. The key is only
    // spent once the document exists, so a retry seen too early is still counted.
    const doc = await deps.runtime.snapshot(RunDoc, runId);
    if (doc === undefined) return;
    seen.add(key);
    await deps.runtime.run((context) =>
      deps.runtime.harness.commit(async (tx) => {
        const run = await tx.doc(RunDoc, runId, { definition: doc.definition, lane: doc.lane });
        run.retryCount += 1;
      }, context),
    );
    deps.log.write("warn", "run.retry", { runId, attempt, at, detail });
  };

  const onLive = (runId: string, live: Readonly<LiveState>): void => {
    const generation = live.generation;
    const retry = generation?.retry;
    const attempt = generation?.attempt;
    if (retry === undefined || attempt === undefined) return;
    void enqueue(() => count(runId, attempt, retry.at, retry.error));
  };

  const attach = async (runId: string, conversationId: number): Promise<void> => {
    if (closed || detaches.has(runId)) return;
    let advanced = false;
    let ended = false;
    const observer = {
      advance(call: { readonly kind: string; readonly value?: unknown }) {
        if (call.kind !== "value" || ended) return;
        advanced = true;
        onLive(runId, call.value as Readonly<LiveState>);
      },
      end() {
        ended = true;
        detaches.delete(runId);
      },
    };
    const observation = await deps.runtime.run((context) =>
      deps.runtime.harness.observeDoc(LiveDoc, toConversationId(conversationId), observer, context),
    );
    if (observation === undefined) return;
    detaches.set(runId, () => {
      ended = true;
      observation.detach();
      detaches.delete(runId);
    });
    if (!advanced && !ended) onLive(runId, observation.value);
  };

  const reconcile = async (): Promise<void> => {
    if (closed) return;
    // Group children are reached through their parent document, never the index.
    // Every indexed run is read on every tick, watched or not: a workflow commits
    // its children to `childRunIds` after it starts, so a skipped parent read
    // would hide each child that appears later. A child has no returned document
    // and is read once, here.
    // The read set is the whole index, not a window: a cap would drop the retry
    // lines of an old live run, and the log promises one line per attempt. A
    // loaded document is served from the session's in-memory cache, so a tick
    // costs one lookup per run rather than one store read.
    const { runIds, docs } = await Effect.runPromise(
      listedRuns().pipe(
        Effect.provideService(
          DurableHarness,
          DurableHarness.make(deps.runtime.harness, deps.runtime.bridge),
        ),
      ),
    );
    for (const runId of runIds) {
      if (closed) return;
      if (detaches.has(runId)) continue;
      const doc = docs.get(runId) ?? (await deps.runtime.snapshot(RunDoc, runId));
      const conversationId = doc?.childConversationId;
      if (conversationId === null || conversationId === undefined) continue;
      await attach(runId, conversationId);
    }
  };

  const schedule = (): void => {
    if (closed) return;
    armed = deps.runtime.timers.setTimeout(() => {
      armed = undefined;
      void enqueue(reconcile);
      schedule();
    }, RETRY_RECONCILE_MS);
  };

  void enqueue(reconcile);
  schedule();

  const unsubscribe = deps.runtime.onState((state) => {
    if (state.kind === "closed" || state.kind === "failing") void close();
  });

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    unsubscribe();
    if (armed !== undefined) {
      deps.runtime.timers.clearTimeout(armed);
      armed = undefined;
    }
    await chain;
    for (const detach of detaches.values()) detach();
    detaches.clear();
  };

  return { close };
};
