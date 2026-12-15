import { Context as EffectContext } from "effect";
import type { Effect, Layer } from "effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type { ModelSourceService } from "../domain/model-source.ts";
import type { WorkflowService } from "../domain/orchestration/workflow.ts";
import type { SkillsCatalogue } from "../domain/skills.ts";
import type { DurableBridge } from "./bridge.ts";
import type { CommitService } from "./commit.ts";
import type { DurableHarness } from "./harness.ts";
import type { ClockService, TimersService } from "./clock.ts";
import type { LogSinkService } from "./log.ts";
import type { McpHostService } from "./mcp.ts";
import type { HarnessParts, SessionRuntime } from "./session.ts";
import type { SessionRuntimeTag } from "./session-tag.ts";
import type { StorageError, StorageService } from "./storage.ts";

/**
 * The shape of one opened session, as a leaf module. `runtime`, `domain` and
 * `extension` modules name the handle without loading `src/layers.ts`, so the
 * composition root depends on them and never the other way round. Only
 * `src/layers.ts` builds the graph these types describe.
 */

/** Every service the seam layer provides. */
export type SessionSeams =
  | StorageService
  // A delegated tool call canonicalises its path through the platform, so the graph
  // a tool runs inside carries both services (D11, D30).
  | FileSystem.FileSystem
  | Path.Path
  | ClockService
  | TimersService
  | LogSinkService
  | ModelSourceService
  | SkillsCatalogue
  | McpHostService;

/** The opened session, exactly once; its close runs in the graph's scope. */
export class SessionCore extends EffectContext.Service<SessionCore, HarnessParts>()(
  "@ftrdotdev/pi-delegates/runtime/handle/SessionCore",
) {}

export type SessionGraphLayer = Layer.Layer<
  | SessionRuntimeTag
  | WorkflowService
  | DurableBridge
  | DurableHarness
  | CommitService
  | SessionCore
  | SessionSeams,
  StorageError
>;

/** What the graph provides: every tag a `SessionHandle.run` effect may require. */
export type SessionGraph = Layer.Success<SessionGraphLayer>;

/** One opened session: the runtime, its graph context, and the close that owns the scope. */
export interface SessionHandle {
  readonly runtime: SessionRuntime;
  /**
   * Provides the graph context; the `ManagedRuntime` never leaves `src/layers.ts`.
   * `R` is covariant, so an effect that requires one graph service fits as well.
   */
  readonly run: <A, E>(effect: Effect.Effect<A, E, SessionGraph>) => Effect.Effect<A, E>;
  /** `ManagedRuntime.dispose`, bounded by the caller's `closeWithin`; already re-awaitable. */
  readonly close: () => Promise<void>;
}

/**
 * The handle a promise-land call site reads. A graph runner may be present (a
 * real handle) or absent (a fixture that only reads the runtime), so a `run`
 * consumer checks it before calling. A `SessionHandle` is assignable to it.
 */
/**
 * The session a call site may read: the runtime, and the graph's runner when the
 * caller opens it. `close` belongs to whoever opened the session, so an accessor
 * the child builds from a graph it already scoped does not carry one.
 */
export type HandleAccessor = {
  readonly runtime: SessionRuntime;
  readonly run?: SessionHandle["run"];
  readonly close?: SessionHandle["close"];
};

/** An accessor whose runner is present: the only shape something may open a scope in. */
export type RunnableAccessor = HandleAccessor & {
  readonly run: NonNullable<HandleAccessor["run"]>;
};
