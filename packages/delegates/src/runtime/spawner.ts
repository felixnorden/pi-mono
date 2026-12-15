import { NodeChildProcessSpawner } from "@effect/platform-node";
import type { ChildRuntime } from "./config.ts";
import type { PolicyEnvMode } from "../domain/policy.ts";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
type ExitCode = ChildProcessSpawner.ExitCode;
import { Context, Deferred, Effect, Layer, Schema } from "effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

/**
 * The one component that starts a process. The Effect-native
 * `ChildProcessSpawner` is the binding: its Node implementation cleans up a
 * POSIX process group and kills the Windows tree, and its handle already
 * reports exit, liveness and kill. The invocation carries identity only: the
 * provider credential arrives later, in the bootstrap frame.
 */

export interface SpawnInvocation {
  /** The launcher module the node executable runs. */
  readonly entry: string;
  readonly socketPath: string;
  readonly token: string;
  readonly runId: string;
  readonly sessionId: string;
  readonly cwd: string;
  /** Where the child scans skills and mcp.json; the supervisor's agent dir. */
  readonly agentDir: string;
  readonly storePath: string;
  readonly lockPath: string;
}

export interface SpawnedChild {
  readonly pid: number;
  /**
   * The executable the supervisor asked for, so the log can name the runtime. It is
   * the rendered command, not proof of what executed: a PATH name may resolve to a
   * wrapper that runs something else.
   */
  readonly command: string;
  /** Completes once the process exits; a reap awaits it. */
  readonly exited: Deferred.Deferred<ExitCode>;
  readonly kill: Effect.Effect<void>;
  readonly isRunning: Effect.Effect<boolean>;
}

/** The spawn failed before a handle existed. */
export class SpawnFailed extends Schema.TaggedError<
  SpawnFailed,
  { readonly brand: unique symbol }
>()("SpawnFailed", { runId: Schema.String, cause: Schema.Defect() }) {}

/** The identity the child reads from its environment; never a credential. */
export const SPAWN_ENV = {
  socketPath: "PI_DELEGATES_SOCKET",
  token: "PI_DELEGATES_TOKEN",
  runId: "PI_DELEGATES_RUN_ID",
  sessionId: "PI_DELEGATES_SESSION_ID",
  cwd: "PI_DELEGATES_CWD",
  agentDir: "PI_DELEGATES_AGENT_DIR",
  storePath: "PI_DELEGATES_STORE",
  lockPath: "PI_DELEGATES_LOCK",
  entry: "PI_DELEGATES_ENTRY",
} as const;

/** One spawn invocation as the environment the child reads. */
export const spawnEnv = (invocation: SpawnInvocation): Record<string, string> => ({
  [SPAWN_ENV.socketPath]: invocation.socketPath,
  [SPAWN_ENV.token]: invocation.token,
  [SPAWN_ENV.runId]: invocation.runId,
  [SPAWN_ENV.sessionId]: invocation.sessionId,
  [SPAWN_ENV.cwd]: invocation.cwd,
  [SPAWN_ENV.agentDir]: invocation.agentDir,
  [SPAWN_ENV.storePath]: invocation.storePath,
  [SPAWN_ENV.lockPath]: invocation.lockPath,
  [SPAWN_ENV.entry]: invocation.entry,
});

/**
 * The ten names an allowlisted child keeps, beside its own identity (D22). Proxy,
 * TLS trust, `NODE_OPTIONS` and `XDG_*` do not survive: `inherit` is the documented
 * escape for a corporate proxy or a private CA.
 */
export const ALLOWLIST_ENV = [
  "PATH",
  "HOME",
  "TMPDIR",
  "SHELL",
  "TERM",
  "USER",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
] as const;

/**
 * The child's environment under one mode: `inherit` adds nothing here and lets the
 * spawn extend the host's, while `allowlist` keeps exactly the named set and the
 * call spawns with `extendEnv: false`, so every other name is gone (D6, D22).
 */
export const envFor = (
  invocation: SpawnInvocation,
  envMode: PolicyEnvMode,
  host: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> => {
  const identity = spawnEnv(invocation);
  if (envMode === "inherit") return identity;
  const kept: Record<string, string> = {};
  for (const name of ALLOWLIST_ENV) {
    const value = host[name];
    if (value !== undefined) kept[name] = value;
  }
  // The identity wins: a host name can never overwrite the one socket and token.
  return { ...kept, ...identity };
};

/** The command line: the node executable and the launcher path, with no argument carrying a secret. */
export interface RenderedSpawn {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Record<string, string>;
}

export const renderSpawn = (
  invocation: SpawnInvocation,
  execPath: string = process.execPath,
  runtime: ChildRuntime = "inherit",
  envMode: PolicyEnvMode = "inherit",
): RenderedSpawn => ({
  // `inherit` follows the host: a Bun-hosted pi already gives a Bun child, and nothing
  // switches on its own. A named runtime comes from PATH, so a wrong name fails the spawn
  // through the existing path rather than falling back to a second process.
  command: runtime === "inherit" ? execPath : runtime,
  args: [invocation.entry],
  cwd: invocation.cwd,
  env: envFor(invocation, envMode),
});

const make = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  childRuntime: ChildRuntime,
  envMode: PolicyEnvMode,
): Spawner["Service"] => ({
  spawn: Effect.fn("Spawner.spawn")(function* (
    invocation: SpawnInvocation,
    envModeOverride?: PolicyEnvMode,
  ) {
    const mode = envModeOverride ?? envMode;
    const rendered = renderSpawn(invocation, process.execPath, childRuntime, mode);
    const handle = yield* spawner
      .spawn(
        ChildProcess.make(rendered.command, rendered.args, {
          cwd: rendered.cwd,
          env: rendered.env,
          // A bounded set is the whole point: the host's names must not leak back in.
          extendEnv: mode === "inherit",
          stdin: "ignore",
          stdout: "ignore",
          stderr: "inherit",
        }),
      )
      .pipe(Effect.mapError((cause) => SpawnFailed.make({ runId: invocation.runId, cause })));

    const exited = yield* Deferred.make<ExitCode>();
    yield* Effect.forkScoped(
      handle.exitCode.pipe(
        // A process the platform cannot report an exit code for — a signalled one, or a
        // watcher that failed — is `-1` as the operations guide documents, never a false
        // failure of the run.
        Effect.orElseSucceed(() => ChildProcessSpawner.ExitCode(-1)),
        Effect.flatMap((code) => Deferred.succeed(exited, code)),
        Effect.ignore,
      ),
    );

    return {
      pid: handle.pid as number,
      command: rendered.command,
      exited,
      kill: handle.kill().pipe(Effect.ignore),
      isRunning: handle.isRunning.pipe(Effect.orElseSucceed(() => false)),
    } satisfies SpawnedChild;
  }),
});

export class Spawner extends Context.Service<
  Spawner,
  {
    readonly spawn: (
      invocation: SpawnInvocation,
      envMode?: PolicyEnvMode,
    ) => Effect.Effect<SpawnedChild, SpawnFailed, import("effect/Scope").Scope>;
  }
>()("@ftrdotdev/pi-delegates/runtime/spawner") {
  /**
   * The production binding: the Effect-native spawner, provided by the platform package.
   * `childRuntime` picks the executable the child starts under; `envMode` is the default
   * environment mode for a spawn that names none, while a run spawn passes its recorded
   * policy's mode so a restart cannot change a parked run's environment.
   */
  static readonly layer = (
    childRuntime: ChildRuntime = "inherit",
    envMode: PolicyEnvMode = "inherit",
  ): Layer.Layer<Spawner, never, FileSystem.FileSystem | Path.Path> =>
    Layer.effect(
      Spawner,
      Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
        Spawner.of(make(spawner, childRuntime, envMode)),
      ),
    ).pipe(Layer.provide(NodeChildProcessSpawner.layer));

  /** A fake that answers from an in-memory registry, because the table above it is the subject. */
  static layerTest(registry: FakeSpawnRegistry = fakeSpawnRegistry()): Layer.Layer<Spawner> {
    return Layer.succeed(
      Spawner,
      Spawner.of({
        spawn: Effect.fn("Spawner.spawnTest")(function* (invocation: SpawnInvocation) {
          // A test may hold the spawn open or observe that it started, so a table
          // whose subject is concurrency does not have to sleep to find the moment.
          if (registry.started !== undefined) yield* Deferred.succeed(registry.started, undefined);
          if (registry.gate !== undefined) yield* Deferred.await(registry.gate);
          if (registry.handles.has(invocation.runId)) {
            return yield* SpawnFailed.make({
              runId: invocation.runId,
              cause: new Error(`a child already runs for ${invocation.runId}`),
            });
          }
          registry.invocations.push(invocation);
          const exited = yield* Deferred.make<ExitCode>();
          const handle: SpawnedChild = {
            pid: 1_000 + registry.invocations.length,
            command: registry.command ?? "node",
            exited,
            // A killed process is gone at once, so a test that kills a handle needs no
            // second scheduler turn before the run may spawn again.
            kill: Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0)).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  registry.handles.delete(invocation.runId);
                }),
              ),
              Effect.orDie,
            ),
            isRunning: Deferred.isDone(exited).pipe(Effect.map((done) => !done)),
          };
          registry.handles.set(invocation.runId, handle);
          // The fake forgets a finished process, as the real one's pid stops existing.
          yield* Deferred.await(exited).pipe(
            Effect.flatMap(() =>
              Effect.sync(() => {
                registry.handles.delete(invocation.runId);
              }),
            ),
            Effect.ignore,
            Effect.forkScoped,
          );
          return handle;
        }),
      }),
    );
  }
}

/** One fake spawn table. */
export interface FakeSpawnRegistry {
  readonly invocations: SpawnInvocation[];
  readonly handles: Map<string, SpawnedChild>;
  /** The runtime name a fake handle reports, so a log assertion can fail for a wrong one. */
  command?: string | undefined;
  /** Completes when a spawn begins, so a test interrupts or joins it at that point. */
  started?: Deferred.Deferred<void> | undefined;
  /** A spawn waits on this while a test holds it open; absent means it never blocks. */
  gate?: Deferred.Deferred<void> | undefined;
}

export const fakeSpawnRegistry = (): FakeSpawnRegistry => ({
  invocations: [],
  handles: new Map(),
});
