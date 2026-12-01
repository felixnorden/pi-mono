import { Layer } from "effect";
import type { WorkflowService } from "../src/domain/orchestration/workflow.ts";
import type { SessionRuntimeTag } from "../src/runtime/session-tag.ts";
import {
  makeSessionSeams,
  openSessionRuntime,
  type SeamDoubles,
  type SessionConfig,
} from "../src/layers.ts";
import type { SessionHandle } from "../src/runtime/handle.ts";
import type { SessionRuntime } from "../src/runtime/session.ts";

/** A fixture's overrides: the session config plus the named seam doubles. */
export type TestSessionDeps = SessionConfig & SeamDoubles;

/** A fixture's session: every runtime field, the handle, and the handle's close. */
export type TestSession = SessionRuntime & {
  readonly handle: SessionHandle;
  readonly close: () => Promise<void>;
};

/**
 * One session for a fixture: the config half goes to the graph, the doubles
 * replace their seam in the production layer, and the returned object closes
 * through the handle.
 */
export const openTestSession = async (
  deps: TestSessionDeps,
  // The production workflow layer unless a test counts its construction.
  workflowLayer?: Layer.Layer<WorkflowService, never, SessionRuntimeTag>,
): Promise<TestSession> => {
  const { storage, now, timers, log, skills, mcp, ...config } = deps;
  const handle: SessionHandle = await openSessionRuntime(
    config,
    undefined,
    makeSessionSeams(config, { storage, now, timers, log, skills, mcp }),
    workflowLayer,
  );
  return Object.assign(handle.runtime, { handle, close: () => handle.close() });
};
