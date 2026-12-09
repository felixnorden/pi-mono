import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  Harness,
  type Conversation,
  type ConversationId,
  type JsonObject,
  type Registry,
  type SessionDocFamilyToken,
  type SessionDocToken,
  type SetTimer,
} from "@earendil-works/pi-durable";
import { Effect, Schema } from "effect";
/* oxlint-disable-next-line effecttsgo/node-builtin-import -- a session path is joined on a sync path with no Effect runtime */
import { join } from "node:path";
import { DurableBridge, type HarnessCalls } from "./bridge.ts";
import { CommitService } from "./commit.ts";
import type { DurableHarness } from "./harness.ts";
import { type DelegatesConfig } from "./config.ts";
import { RetryAttemptFailed, retryPromise, type RetryPolicy } from "./retry.ts";
import type { DelegatesTasks } from "./extensions.ts";
import type { DefinitionCatalogue } from "../domain/definitions.ts";
import { sweepRequests } from "../domain/orchestration/requests.ts";
import type { RuntimeState, RuntimeStateMachine } from "./runtime-state.ts";
import type { HostDefaults } from "../domain/orchestration/launch.ts";
import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import { reasonOf, type LogSink } from "./log.ts";
import type { McpHost, McpPresence } from "./mcp.ts";
import { SkillsCatalogue } from "../domain/skills.ts";
import type { Timers } from "./clock.ts";
import type { SettleSignal } from "../domain/settlement.ts";

export interface SessionIdentity {
  readonly sessionId: string;
  readonly sessionDir: string;
  readonly cwd: string;
  readonly agentDir: string;
}

export type { RuntimeState } from "./runtime-state.ts";

export interface SessionRuntime {
  readonly storePath: string;
  readonly sessionId: string;
  readonly harness: Harness;
  readonly root: Conversation;
  readonly bridge: DurableBridge["Service"];
  /** Every harness call crosses the bridge; domain errors stay outside it. */
  readonly run: <A>(
    operation: (context: Context) => Promise<A>,
    signal?: AbortSignal,
  ) => Promise<A>;
  /** One operation, retried on the session's clock; the last failure wins. */
  readonly retry: <A>(operation: () => Promise<A>, policy: RetryPolicy) => Promise<A>;
  readonly config: DelegatesConfig;
  /** The one log sink a surface writes diagnostics and failures to. */
  readonly log: LogSink;
  readonly registry: Registry;
  readonly tasks: DelegatesTasks;
  /** The registered definitions a workflow resolves at launch. */
  readonly catalogue: DefinitionCatalogue;
  /** The host model a scripted child fills in, read at each launch. */
  readonly host: () => HostDefaults;
  /** The one code mode sandbox; it closes after the harness. */
  readonly sandbox: CodemodeSandboxBase;
  /** The session's skill catalogue; one scan when the runtime opens. */
  readonly skills: SkillsCatalogue["Service"];
  /** The MCP servers this session connects to; none in a read-only runtime. */
  readonly mcp: McpHost;
  /** Configured servers with no live connection. */
  readonly mcpPresence: McpPresence;
  /** The clock the domain reads, shared with the harness. */
  readonly now: () => number;
  /** The timer source the domain reads, shared with the harness. */
  readonly timers: Timers;
  /** The one in-process settle signal: the recorder emits, the batcher listens. */
  readonly settle: SettleSignal;
  readonly state: RuntimeState;
  readonly onState: (listener: (state: RuntimeState) => void) => () => void;
  snapshot<T extends JsonObject>(token: SessionDocToken<T>): Promise<Readonly<T> | undefined>;
  snapshot<T extends JsonObject, I extends JsonValue>(
    token: SessionDocFamilyToken<T, I>,
    key: string,
  ): Promise<Readonly<T> | undefined>;
}

/** A family token's definition carries `family: true`; a singleton token's does not. */
export const isFamilyToken = <T extends JsonObject, I extends JsonValue>(
  token: SessionDocToken<T> | SessionDocFamilyToken<T, I>,
): token is SessionDocFamilyToken<T, I> => "family" in token.definition;

export const storePathFor = (identity: SessionIdentity): string =>
  join(identity.sessionDir, `delegates-${identity.sessionId}.sqlite`);

/** The harness's timer seam, armed by the runtime's one timer source. */
export const setTimerFrom =
  (timers: Timers): SetTimer =>
  (callback, delayMs) => {
    const handle = timers.setTimeout(callback, delayMs);
    return () => timers.clearTimeout(handle);
  };

// Re-exported from a leaf module: `workflow.ts` requires the tag, and this file
// reaches `workflow.ts` through `extensions.ts`.
export { SessionRuntimeTag } from "./session-tag.ts";

/**
 * Filled once, after the runtime object exists, for getters created before it.
 *
 * Two registries reach the same runtime on purpose. This one is filled inside
 * `buildSessionRuntime`, before the handle exists, because `harness.resume()`
 * runs in the same turn and the registry's thunks (`admission.inspect`,
 * `mcpPresence`) read it. The handle's `Ref` is written only once the handle is
 * built, so it cannot serve that window.
 */
export interface RuntimeHolder {
  runtime?: SessionRuntime;
}

export interface SessionSnapshot {
  <T extends JsonObject>(token: SessionDocToken<T>): Promise<Readonly<T> | undefined>;
  <T extends JsonObject, I extends JsonValue>(
    token: SessionDocFamilyToken<T, I>,
    key: string,
  ): Promise<Readonly<T> | undefined>;
}

/**
 * Everything the opened harness owns, before the bridge exists. The graph
 * builds it once and hands it to `buildSessionRuntime`; `close` runs the three
 * closes once and is shared with the scope's finalizer.
 */
export interface HarnessParts extends RuntimeStateMachine {
  readonly storePath: string;
  readonly sessionId: string;
  readonly harness: Harness;
  readonly root: Conversation;
  readonly calls: HarnessCalls;
  readonly config: DelegatesConfig;
  readonly log: LogSink;
  readonly registry: Registry;
  readonly tasks: DelegatesTasks;
  readonly catalogue: DefinitionCatalogue;
  readonly host: () => HostDefaults;
  readonly sandbox: CodemodeSandboxBase;
  readonly skills: SkillsCatalogue["Service"];
  readonly mcp: McpHost;
  readonly mcpPresence: McpPresence;
  readonly now: () => number;
  readonly timers: Timers;
  readonly settle: SettleSignal;
  readonly snapshot: SessionSnapshot;
  /** The three closes, in order: the graph's scope runs this effect once. */
  readonly close: Effect.Effect<void>;
  readonly holder: RuntimeHolder;
}

/**
 * The promise accessor `SessionRuntime.run`: one harness call, run for a caller
 * that holds a promise. It is a module-level function so the assembly carries no
 * promise re-entry of its own.
 */
const runOnBridge =
  (bridge: DurableBridge["Service"]) =>
  <A>(operation: (context: Context) => Promise<A>, signal?: AbortSignal): Promise<A> =>
    Effect.runPromise(bridge.call(operation), signal === undefined ? undefined : { signal });

/**
 * The promise accessor `SessionRuntime.retry`. The retry policy lives on the
 * session's clock, so the domain never arms a second timer for a failed attempt.
 */
const retryOnClock = <A>(operation: () => Promise<A>, policy: RetryPolicy): Promise<A> =>
  Effect.runPromise(retryPromise(operation, policy)).catch((error: unknown): never => {
    // A promise boundary keeps the operation's own error, as `run` does.
    throw Schema.is(RetryAttemptFailed)(error) ? error.cause : error;
  });

/**
 * Assembles the public runtime from the opened session, reading the graph's
 * bridge and harness service. It creates no scope and owns no close of its own:
 * `close` arrives from the graph's finalizer. The start-up sweep runs here, so a
 * session whose handle exists has already pruned its stale requests.
 */
export const buildSessionRuntime = Effect.fn("buildSessionRuntime")(function* (
  core: HarnessParts,
): Effect.fn.Return<SessionRuntime, never, DurableBridge | DurableHarness> {
  const bridge = yield* DurableBridge;
  const run = runOnBridge(bridge);

  core.setState({ kind: "ready" });
  core.harness.resume();

  void core.harness.closed.then((end) => {
    const reason = end.kind === "failed" ? reasonOf(end.error) : undefined;
    const failing = core.state();
    if (failing.kind !== "failing")
      core.setState({ kind: "closed", ...(reason === undefined ? {} : { reason }) });
    else core.setState({ kind: "closed", reason: failing.reason });
  });

  // The runtime is the core minus its owner-only members, plus the bridge and the
  // getter. The spread keeps the two shapes in step; a field added to the core that the
  // runtime exposes needs no second line here.
  const {
    calls: _calls,
    setState: _setState,
    close: _close,
    holder: _holder,
    state,
    ...shared
  } = core;
  const runtime: SessionRuntime = {
    ...shared,
    bridge,
    run,
    retry: retryOnClock,
    get state() {
      return state();
    },
  };
  core.holder.runtime = runtime;
  // The start-up sweep never fails the session; see `sweepRequests`.
  yield* sweepRequests(runtime).pipe(
    Effect.provideService(CommitService, CommitService.make(bridge)),
  );
  return runtime;
});

/** A conversation id as the harness records it. */
export type { ConversationId };
