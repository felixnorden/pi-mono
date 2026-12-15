/* oxlint-disable effecttsgo/async-function -- the child entry owns the one dynamic module load; the promise stops here */
import { Context, Effect, Fiber, Layer, Schema } from "effect";
import type { Scope } from "effect";
import { StoreLock, type LockHandle } from "./lock.ts";
import { runChild } from "./run.ts";
import { failureDetailText, fileLogSink, sessionLogPath } from "../runtime/log.ts";
import { guard } from "./guardian.ts";
import { applyControl } from "./control.ts";
import { type ChildFeed } from "./feed.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import type { SessionGraph } from "../runtime/handle.ts";
import type { BootstrapFrame } from "../transport/contract.ts";
import type { HandleAccessor } from "../runtime/handle.ts";
import { ChildLink } from "../runtime/link.ts";
import { LogSinkService } from "../runtime/log.ts";
import { SPAWN_ENV, type SpawnInvocation } from "../runtime/spawner.ts";

/**
 * The child's first act: dial the one socket, receive the frame, lock before
 * opening the store, build the graph, publish the first state (that fold is
 * readiness), then replay the supervisor's tail. The provider configuration
 * lives only in the frame the graph receives; a failing path logs one fixed
 * line and carries no field that could echo it.
 */

/** The child's opened graph: the feed is what the supervisor observes, and the runtime is what runs the task. */
export interface ChildGraph {
  readonly feed: ChildFeed;
  readonly frame: BootstrapFrame;
  readonly runtime: SessionRuntime;
  readonly context: Context.Context<SessionGraph>;
  /**
   * The accessor the run task, the gates and the toolkit read the session through.
   * The graph fills it before the run starts; a child that skipped that step faulted
   * its run task at submission.
   */
  readonly session: HandleAccessor;
  /** How often this child publishes a heartbeat. */
  readonly heartbeatMs: number;
}

/** The seam that opens the run store and builds the child graph. */
export class ChildGraphBuilder extends Context.Service<
  ChildGraphBuilder,
  {
    readonly build: (
      frame: BootstrapFrame,
      invocation: SpawnInvocation,
    ) => Effect.Effect<ChildGraph, BootFailed, Scope.Scope>;
  }
>()("@ftrdotdev/pi-delegates/child/main/ChildGraphBuilder") {}
export const ChildGraphBuilderTestLayer = (
  handler: ChildGraphBuilder["Service"],
): Layer.Layer<ChildGraphBuilder> => Layer.succeed(ChildGraphBuilder, handler);

/** The child could not boot; the process exits with `exitCode`. */
export class BootFailed extends Schema.TaggedError<BootFailed, { readonly brand: unique symbol }>()(
  "BootFailed",
  { detail: Schema.String, exitCode: Schema.Finite },
) {}

/** One booted child: the frame, the lock it holds, and the graph it opened. */
export interface BootedChild {
  readonly frame: BootstrapFrame;
  readonly lock: LockHandle;
  readonly graph: ChildGraph;
}

const fail = (log: LogSinkService["Service"], detail: string): Effect.Effect<never, BootFailed> =>
  Effect.gen(function* () {
    // One line, fixed text: a frame value or a provider key can never reach it.
    log.write("error", "child.boot_failed", { detail });
    return yield* BootFailed.make({ detail, exitCode: 1 });
  });

export const bootstrap = (
  invocation: SpawnInvocation,
): Effect.Effect<
  BootedChild,
  BootFailed,
  ChildLink | StoreLock | ChildGraphBuilder | LogSinkService | Scope.Scope
> =>
  Effect.gen(function* () {
    const link = yield* ChildLink;
    const lock = yield* StoreLock;
    const builder = yield* ChildGraphBuilder;
    const log = yield* LogSinkService;

    const frame = yield* link.bootstrap(invocation).pipe(
      Effect.mapError(() => "handshake refused"),
      Effect.catch((detail) => fail(log, detail)),
    );

    // The frame names its run in the toolkit; a foreign answer never opens a store.
    if (frame.plan.toolkit.runId !== invocation.runId) {
      return yield* fail(log, "identity mismatch");
    }

    const handle = yield* lock
      .acquire(invocation.lockPath, {
        pid: process.pid,
        generation: invocation.token,
        runId: invocation.runId,
      })
      .pipe(
        Effect.mapError((cause) => (cause._tag === "LockHeld" ? "lock held" : "lock failed")),
        Effect.catch((detail) => fail(log, detail)),
      );

    const graph = yield* builder.build(frame, invocation).pipe(
      Effect.mapError((error) => error.detail),
      Effect.catch((detail) => fail(log, detail)),
      Effect.tapError(() => handle.release),
    );

    yield* graph.feed.publishState("running").pipe(
      Effect.tapError(() => handle.release),
      Effect.orElseSucceed(() => undefined),
    );

    // The heartbeat starts after readiness and stops at the terminal state: it is
    // the only liveness signal the supervisor has.
    yield* Effect.forkScoped(graph.feed.heartbeat(graph.heartbeatMs).pipe(Effect.ignore));

    return { frame, lock: handle, graph };
  });

/** The identity a child reads from its environment, or a named failure. */
export const invocationFromEnv = (env: NodeJS.ProcessEnv): SpawnInvocation | undefined => {
  const read = (key: string): string | undefined => {
    const value = env[key];
    return value === undefined || value === "" ? undefined : value;
  };
  const entry = read(SPAWN_ENV.entry);
  const socketPath = read(SPAWN_ENV.socketPath);
  const token = read(SPAWN_ENV.token);
  const runId = read(SPAWN_ENV.runId);
  const sessionId = read(SPAWN_ENV.sessionId);
  const cwd = read(SPAWN_ENV.cwd);
  const agentDir = read(SPAWN_ENV.agentDir);
  const storePath = read(SPAWN_ENV.storePath);
  const lockPath = read(SPAWN_ENV.lockPath);
  if (
    entry === undefined ||
    socketPath === undefined ||
    token === undefined ||
    runId === undefined ||
    sessionId === undefined ||
    cwd === undefined ||
    agentDir === undefined ||
    storePath === undefined ||
    lockPath === undefined
  ) {
    return undefined;
  }
  return { entry, socketPath, token, runId, sessionId, cwd, agentDir, storePath, lockPath };
};

/**
 * The reason a failure names, read from the error's own fields first: a schema
 * tagged error carries its payload in fields and leaves `message` empty, so the
 * message alone would print `BootFailed: ` and drop the reason.
 */
export const describeFailure = (cause: unknown): string => {
  if (!(cause instanceof Error)) return String(cause);
  const field = (cause as Error & { readonly detail?: unknown }).detail;
  const named = typeof field === "string" && field !== "" ? field : undefined;
  const message = cause.message === "" ? undefined : cause.message;
  return `${cause.name}: ${named ?? message ?? "(no detail)"}`;
};

/**
 * The detail a crash line carries: the failure's own reason, bounded the way every
 * other `detail` field is — 200 characters with the middle elided, so one long cause
 * cannot widen the log.
 */
export const crashDetailOf = (cause: unknown): string =>
  failureDetailText(describeFailure(cause)) ?? "(no detail)";

/**
 * The child process entry: read the identity, build the child graph, boot, and
 * stay alive until the supervisor reaps the process. The dynamic import is the
 * second promise periphery in the change; it stops here.
 */
export const main = async (): Promise<void> => {
  const invocation = invocationFromEnv(process.env);
  if (invocation === undefined) {
    process.exitCode = 1;
    return;
  }
  const { ChildRuntimeLayer } = await import("../layers.ts");
  const program = Effect.scoped(
    Effect.gen(function* () {
      const booted = yield* bootstrap(invocation);
      const link = yield* ChildLink;
      // The control stream runs beside the task: a settle or a stop must reach a
      // task that is waiting on a signal or a model turn, not only after it ends.
      const guarding = yield* Effect.forkScoped(
        guard(link, booted.frame.lastAppliedControl, (message) =>
          applyControl(message, booted.graph.runtime).pipe(
            Effect.provide(booted.graph.context),
            Effect.flatMap(() =>
              booted.graph.feed.publishControlApplied(message.id, message.requestId),
            ),
            Effect.catchTag("FeedFull", (error) => Effect.die(error)),
          ),
        ),
      );
      // The run settles or parks and the feed has published every state; the
      // process then stays for control until the supervisor reaps it.
      yield* runChild(booted.frame, booted.graph.runtime, booted.graph.feed).pipe(
        Effect.provide(booted.graph.context),
      );
      return yield* Fiber.join(guarding);
    }),
  );
  // A child that dies must say why: its stderr is inherited, and the session log keeps
  // the line after the terminal has scrolled.
  await Effect.runPromise(program.pipe(Effect.provide(ChildRuntimeLayer(invocation)))).catch(
    (cause) => {
      // The durable line comes first: the sink never throws, and the terminal write is the one
      // that can, so a broken stderr must not cost the only record of the cause. The exit code
      // is set before that write for the same reason.
      fileLogSink(sessionLogPath(invocation.storePath)).write("error", "child.crashed", {
        runId: invocation.runId,
        detail: crashDetailOf(cause),
      });
      process.exitCode = 1;
      // The terminal keeps the whole reason; only the log's display-only `detail` is bounded.
      process.stderr.write(`pi-delegates-child failed: ${describeFailure(cause)}\n`);
    },
  );
};
