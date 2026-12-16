import type { Effect, Layer } from "effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type { ControlPlane } from "../control/plane.ts";
import type { Projection } from "../control/projection.ts";
import type { ClockService, TimersService } from "./clock.ts";
import type { LogSink, LogSinkService } from "./log.ts";
import type { LaunchCatalog, SessionServer } from "./session-server.ts";
import type { ControlOutbox } from "./outbox.ts";
import type { Spawner } from "./spawner.ts";
import type { RunRouter } from "./router.ts";
import type { Children } from "./children.ts";
import type { SettleBus } from "./settle-bus.ts";
import type { Retention, RetentionSignal } from "./retention.ts";
import type { AdmissionService } from "./admission-service.ts";
import type { GroupCoordinator } from "../domain/orchestration/group.ts";
import type { Broker } from "./broker.ts";
import type { ModelSourceService } from "../domain/model-source.ts";
import type { SkillsCatalogue, SkillsSource } from "../domain/skills.ts";
import type { McpHostService } from "./mcp.ts";
import type { DefinitionCatalogue } from "../domain/definitions.ts";
import type { HostDefaults } from "../domain/orchestration/launch.ts";
import type { Models } from "@earendil-works/pi-ai/models";

/**
 * The supervisor's handle, as a leaf module. `runtime`, `domain` and
 * `extension` modules name it without loading `src/layers.ts`, so the
 * composition root depends on them and never the other way round. Only
 * `src/layers.ts` builds the graph these types describe.
 */

/** Every service the supervisor graph provides. */
export type SupervisorSeams =
  | ControlPlane
  | Projection
  | LaunchCatalog
  | SessionServer
  | ControlOutbox
  | Spawner
  | Children
  | AdmissionService
  | RunRouter
  | SettleBus
  | Retention
  | RetentionSignal
  | GroupCoordinator
  | Broker
  | ModelSourceService
  | SkillsCatalogue
  | McpHostService
  | ClockService
  | TimersService
  | LogSinkService
  | FileSystem.FileSystem
  | Path.Path;

/** What the graph provides: every tag a `SupervisorHandle.run` effect may require. */
export type SupervisorGraph = SupervisorSeams;

export type SupervisorGraphLayer = Layer.Layer<SupervisorSeams, never, never>;

/** One opened supervisor: the socket it bound, the plane it owns, and its close. */
export interface SupervisorRuntime {
  readonly sessionId: string;
  readonly sessionDir: string;
  readonly socketPath: string;
  readonly controlPlanePath: string;
  readonly runStoreDir: string;
  readonly log: LogSink;
  /** The session's resolved config; a surface reads a wait bound from it. */
  readonly config: import("./config.ts").DelegatesConfig;
}

export interface SupervisorHandle {
  readonly runtime: SupervisorRuntime;
  /** Provides the supervisor graph context; the `ManagedRuntime` never leaves `src/layers.ts`. */
  readonly run: <A, E>(effect: Effect.Effect<A, E, SupervisorGraph>) => Effect.Effect<A, E>;
  /** `ManagedRuntime.dispose`, already re-awaitable. */
  readonly close: () => Promise<void>;
}

/** The production inputs the supervisor graph needs. */
export interface SupervisorConfig {
  readonly identity: {
    readonly sessionId: string;
    readonly sessionDir: string;
    readonly cwd: string;
    readonly agentDir: string;
  };
  readonly config?: import("./config.ts").DelegatesConfig;
  readonly log?: LogSink;
  readonly now?: () => number;
  /** The supervisor generation in the socket path; its pid by default. */
  readonly generation?: string;
  /** The host's model source: the router resolves one credential per claim. */
  readonly models?: Models;
  /** The session's definitions; the router binds a claim's toolkit against them. */
  readonly catalogue?: DefinitionCatalogue;
  /** The host model a launch inherits when the definition names none. */
  readonly host?: () => HostDefaults;
  /**
   * Skill metadata the host exposes. Required from the consumer: the extension
   * entry scans Pi's configured skill paths with the host package and passes the
   * result; an embedder supplies the pair itself so no skill is silently missed.
   */
  readonly skills: SkillsSource;
  /** The runtime reads `.pi/mcp.json` only when the project is trusted. */
  readonly projectTrusted?: boolean;
  /** A missing MCP server is a notice, as in the session graph. */
  readonly notify?: (message: string) => void;
}
