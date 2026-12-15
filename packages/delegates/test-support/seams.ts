/* oxlint-disable effecttsgo/async-function -- `openTestSession` stands in for the promise-shaped session entry, `openSessionRuntime` */
import { Effect } from "effect";
import type { SessionGraph, SessionHandle } from "../src/runtime/handle.ts";
import type { SessionRuntime } from "../src/runtime/session.ts";
import {
  SessionSeamsLayer,
  openSessionRuntime,
  type GraphOverlay,
  type SeamDoubles,
  type SessionConfig,
} from "../src/layers.ts";

/** A fixture's overrides: the session config plus the named seam doubles. */
export type TestSessionDeps = SessionConfig & SeamDoubles;

/** A fixture's session: every runtime field, the handle, and the handle's close. */
export type TestSession = SessionRuntime & {
  readonly handle: SessionHandle;
  readonly close: () => Promise<void>;
};

/** Runs one converted read inside a fixture session's graph: the crossing the read path needs. */
export const runIn = <A, E>(
  session: TestSession,
  effect: Effect.Effect<A, E, SessionGraph>,
): Promise<A> => Effect.runPromise(session.handle.run(effect));

/**
 * One session for a fixture: the config half goes to the graph, the doubles
 * replace their seam in the production layer, and the returned object closes
 * through the handle.
 */
export const openTestSession = async (
  deps: TestSessionDeps,
  // The production workflow layer and harness binding unless a test overlays one.
  overlay?: GraphOverlay,
): Promise<TestSession> => {
  const { storage, now, timers, log, skills, mcp, ...config } = deps;
  const handle: SessionHandle = await openSessionRuntime(
    config,
    undefined,
    SessionSeamsLayer(config, { storage, now, timers, log, skills, mcp }),
    overlay,
  );
  return Object.assign(handle.runtime, { handle, close: () => handle.close() });
};
