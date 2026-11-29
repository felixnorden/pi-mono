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
import { conversationEnv } from "./execution-env.ts";
import { readDelegatesConfig, type DelegatesConfig } from "./config.ts";
import { createDelegatesRegistry, type DelegatesTasks } from "./extensions.ts";
import { createCatalogue, type DefinitionCatalogue } from "../domain/definitions.ts";
import type { HostDefaults } from "../domain/orchestration/launch.ts";
import { refusingSandbox } from "../domain/orchestration/workflow.ts";
import type { ViewPort } from "../domain/view.ts";
import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import { logReport, nullLogSink, errorFields, reasonOf, type LogSink } from "./log.ts";
import {
  connectServers,
  readMcpConfig,
  referencedServers,
  type McpClientFactory,
  type McpHost,
  type McpPresence,
} from "./mcp.ts";
import {
  createSkills,
  emptySkills,
  type SkillRoots,
  type SkillsService,
} from "../domain/skills.ts";
import { systemTimers, type Timers } from "./timers.ts";
import type { AdmissionHost } from "../domain/orchestration/admission.ts";
import { pruneRequests } from "../domain/orchestration/requests.ts";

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
  /** The one sink; default `nullLogSink`. */
  readonly log?: LogSink;
  readonly onReport?: (report: Report) => void;
  /** The one clock; default `Date.now`. */
  readonly now?: () => number;
  /** The one timer source; default `systemTimers`. */
  readonly timers?: Timers;
  /** Overrides the Pi skill roots in tests. */
  readonly skills?: SkillRoots;
  /** The registered definitions a scripted child resolves; default none. */
  readonly catalogue?: DefinitionCatalogue;
  /** The host model a scripted child fills in, read at each launch; default empty. */
  readonly host?: () => HostDefaults;
  /** Overrides the code mode sandbox in tests. */
  readonly sandbox?: CodemodeSandboxBase;
  /** The project's trust answer; the runtime reads `.pi/mcp.json` only when true. */
  readonly projectTrusted?: boolean;
  /** Overrides the file-backed MCP host in tests. */
  readonly mcp?: McpHost;
  /** Overrides the real MCP transport factory in tests. */
  readonly mcpFactory?: McpClientFactory;
  /** Shows one host notice, such as a dropped MCP connection; default none. */
  readonly notify?: (message: string) => void;
}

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
  readonly skills: SkillsService;
  /** The MCP servers this session connects to; none in a read-only runtime. */
  readonly mcp: McpHost;
  /** Configured servers with no live connection. */
  readonly mcpPresence: McpPresence;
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

export type ReadOnlyRuntime = ViewPort & { readonly close: () => Promise<void> };

/** A family token's definition carries `family: true`; a singleton token's does not. */
const isFamilyToken = <T extends JsonObject, I extends JsonValue>(
  token: SessionDocToken<T> | SessionDocFamilyToken<T, I>,
): token is SessionDocFamilyToken<T, I> => "family" in token.definition;

export const storePathFor = (identity: SessionIdentity): string =>
  join(identity.sessionDir, `delegates-${identity.sessionId}.sqlite`);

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
  const log = deps.log ?? nullLogSink;
  for (const diagnostic of config.diagnostics) {
    log.write("warn", diagnostic.code, { detail: diagnostic.detail });
  }
  const storage = deps.storage ?? (await openNodeSqliteStorage(storePath));
  const now = deps.now ?? (() => Date.now());
  const timers = deps.timers ?? systemTimers;
  const roots = deps.skills ?? {
    cwd: deps.identity.cwd,
    agentDir: deps.identity.agentDir,
    skillPaths: [],
  };
  const skills = createSkills(roots);
  for (const diagnostic of skills.diagnostics()) {
    log.write("warn", diagnostic.code, { detail: diagnostic.detail });
  }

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
  const runtimeRef: { current?: SessionRuntime } = {};
  const catalogue = deps.catalogue ?? createCatalogue([]);
  const mcpConfig = readMcpConfig({
    agentDir: deps.identity.agentDir,
    cwd: deps.identity.cwd,
    projectTrusted: deps.projectTrusted ?? false,
  });
  const notify = deps.notify;
  const mcp =
    deps.mcp ??
    (await connectServers(mcpConfig.servers, log, {
      referenced: referencedServers(catalogue.all, mcpConfig.servers),
      timers,
      sessionDir: deps.identity.sessionDir,
      ...(deps.mcpFactory === undefined ? {} : { factory: deps.mcpFactory }),
      ...(notify === undefined
        ? {}
        : {
            onLost: (server: string) =>
              notify(
                `MCP server "${server}" disconnected; its tools fail until the session restarts.`,
              ),
          }),
    }));
  for (const diagnostic of [...mcpConfig.diagnostics, ...mcp.diagnostics]) {
    log.write("warn", diagnostic.code, { detail: diagnostic.detail });
  }
  const host =
    deps.host ?? (() => ({ model: { provider: "", modelId: "" }, thinkingLevel: "low" }));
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
  const installed = createDelegatesRegistry({
    admission,
    skills,
    ...(deps.sandbox === undefined ? {} : { sandbox: deps.sandbox }),
    mcp,
    log,
    timers,
    mcpPresence: () => runtimeRef.current?.mcpPresence,
    runtime: () => {
      if (runtimeRef.current === undefined) {
        throw new Error("The delegation runtime is not open.");
      }
      return runtimeRef.current;
    },
  });
  registryRef.current = installed;
  const openHarness = async () => {
    let harness: Harness | undefined;
    try {
      harness = await Harness.open(
        storage,
        {
          models: deps.models,
          registry: installed.registry,
          env: conversationEnv(deps.identity.cwd),
          now,
          setTimer: setTimerFrom(timers),
          onReport: (report) => {
            deps.onReport?.(report);
            logReport(log, report);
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
      // The registry ran before the harness opened, so its sandbox exists and must stop too.
      await installed.sandbox.close().catch(() => undefined);
      await mcp.close().catch(() => undefined);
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
  const bridge = Effect.runSync(DurableBridge.pipe(Effect.provide(DurableBridge.layer(calls))));

  const run = <A>(operation: (context: Context) => Promise<A>, signal?: AbortSignal): Promise<A> =>
    Effect.runPromise(bridge.call(operation), signal === undefined ? undefined : { signal });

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
  ): Promise<Readonly<T> | undefined> => {
    if (isFamilyToken(token)) {
      if (key === undefined) {
        return Promise.reject(new Error("A family document token needs a key."));
      }
      return run((context) => harness.snapshot(token, key, context));
    }
    return run((context) => harness.snapshot(token, context));
  };

  const runtime: SessionRuntime = {
    storePath,
    sessionId: deps.identity.sessionId,
    harness,
    root,
    bridge,
    run,
    config,
    log,
    registry: installed.registry,
    tasks: installed.tasks,
    catalogue,
    host,
    sandbox: installed.sandbox,
    skills,
    mcp,
    mcpPresence: mcp.presence,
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
      await mcp.close();
      await installed.sandbox.close();
    },
  };
  runtimeRef.current = runtime;
  try {
    const pruned = await pruneRequests(runtime);
    if (pruned > 0) log.write("info", "requests.pruned", { retired: pruned });
  } catch (error) {
    // A failed sweep must not stop the session; the next start retries it.
    log.write("warn", "requests.prune_failed", errorFields(error));
  }
  return runtime;
}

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
  const skills = emptySkills();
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
