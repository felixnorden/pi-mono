import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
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
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Effect, Schema } from "effect";
/* oxlint-disable-next-line effecttsgo/node-builtin-import -- a session path is joined on a sync path with no Effect runtime */
import { join } from "node:path";
import { DurableBridge, type HarnessCalls } from "./bridge.ts";
import { type DelegatesConfig } from "./config.ts";
import { RetryAttemptFailed, retryPromise, type RetryPolicy } from "./retry.ts";
import { createDelegatesRegistry, type DelegatesTasks } from "./extensions.ts";
import type { DefinitionCatalogue } from "../domain/definitions.ts";
import { sweepRequests } from "../domain/orchestration/requests.ts";
import type { RuntimeState, RuntimeStateMachine } from "./runtime-state.ts";
import type { HostDefaults } from "../domain/orchestration/launch.ts";
import { refusingSandbox } from "../domain/orchestration/workflow-section.ts";
import type { ViewPort } from "../domain/view.ts";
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

export type ReadOnlyRuntime = ViewPort & { readonly close: () => Promise<void> };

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
  readonly close: () => Promise<void>;
  readonly holder: RuntimeHolder;
}

/**
 * Assembles the public runtime from the opened session and the bridge. It
 * receives both, so it cannot create a scope and owns no close of its own:
 * `close` arrives from the graph's finalizer.
 */
export const buildSessionRuntime = async (
  core: HarnessParts,
  bridge: DurableBridge["Service"],
): Promise<SessionRuntime> => {
  const run = <A>(operation: (context: Context) => Promise<A>, signal?: AbortSignal): Promise<A> =>
    Effect.runPromise(bridge.call(operation), signal === undefined ? undefined : { signal });

  // The retry policy lives on the session's clock, so the domain never arms a
  // second timer for a failed attempt.
  const retry = <A>(operation: () => Promise<A>, policy: RetryPolicy): Promise<A> =>
    Effect.runPromise(retryPromise(operation, policy)).catch((error: unknown): never => {
      // A promise boundary keeps the operation's own error, as `run` does.
      throw Schema.is(RetryAttemptFailed)(error) ? error.cause : error;
    });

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
    retry,
    get state() {
      return state();
    },
  };
  core.holder.runtime = runtime;
  // The start-up sweep never fails the session; see `sweepRequests`.
  await sweepRequests(runtime);
  return runtime;
};
/**
 * The read-only viewer path: it opens an existing store, exposes only reads and
 * runs no task. The registry gets no session runtime, so it installs no run
 * tools: a viewer can read runs and cannot start or control one. The refused
 * `/delegates` reader opens it; `session.test.ts` proves reads succeed and
 * writes are refused.
 */
export async function openReadOnlyRuntime(options: {
  readonly storePath: string;
  readonly models: Models;
  /** Overrides the refusing sandbox in tests. */
  readonly sandbox?: CodemodeSandboxBase;
}): Promise<ReadOnlyRuntime> {
  const storage = await openNodeSqliteStorage(options.storePath);
  const skills = SkillsCatalogue.make();
  const installed = createDelegatesRegistry({
    admission: {
      inspect: () => Promise.reject(new Error("a read-only viewer runs no task")),
      caps: () => ({ laneCap: 0, sessionCeiling: 0 }),
      pollMs: 1000,
    },
    skills,
    sandbox: options.sandbox ?? refusingSandbox(),
  });
  const harness = await Harness.open(
    storage,
    {
      models: options.models,
      registry: installed.registry,
      readOnly: true,
    },
    BACKGROUND_CONTEXT,
  );
  const snapshot = <T extends JsonObject, I extends JsonValue>(
    token: SessionDocToken<T> | SessionDocFamilyToken<T, I>,
    key?: string,
  ): Promise<Readonly<T> | undefined> => {
    if (isFamilyToken(token)) {
      if (key === undefined) {
        return Promise.reject(new Error("A family document token needs a key."));
      }
      return harness.snapshot(token, key, BACKGROUND_CONTEXT);
    }
    return harness.snapshot(token, BACKGROUND_CONTEXT);
  };
  return {
    harness,
    registry: installed.registry,
    skills,
    snapshot,
    run: (operation) => operation(BACKGROUND_CONTEXT),
    close: async () => {
      await harness.close(BACKGROUND_CONTEXT);
      await installed.sandbox.close();
    },
  };
}

/** A conversation id as the harness records it. */
export type { ConversationId };
