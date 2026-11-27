import { Context, Effect, Layer, Path } from "effect";
import * as FileSystem from "effect/FileSystem";
import * as CP from "effect/process";
import {
  discoverRuntimes,
  platformRuntimeEnv,
  type RuntimeEnv,
  type RuntimeInfo,
} from "./runtime.ts";
import { SessionLifecycleService } from "./session-lifecycle.ts";
import type { FooterState } from "./state.ts";

const CACHE_MAX = 32;

/** Wraps an env with the bounded fingerprint→version cache; one loop stays in discovery (D9). */
const withCache = (env: RuntimeEnv): RuntimeEnv => {
  const cache = new Map<string, { fingerprint: string; version: string | undefined }>();
  return {
    matches: env.matches,
    fingerprint: env.fingerprint,
    version: Effect.fnUntraced(function* (def, cwd) {
      const fingerprint = yield* env.fingerprint(cwd, def);
      const key = `${cwd}\0${def.name}`;
      const cached = cache.get(key);
      if (cached !== undefined && cached.fingerprint === fingerprint) return cached.version;
      const version = yield* env.version(def, cwd);
      cache.set(key, { fingerprint, version });
      while (cache.size > CACHE_MAX) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
      return version;
    }),
  };
};

/** The service body, independent of how the env was supplied. */
const buildRuntimeInfoService = (
  env: RuntimeEnv,
  getState: () => FooterState,
  getGeneration: () => number,
): RuntimeInfoService["Service"] => {
  const cachedEnv = withCache(env);
  const refresh = Effect.fn("RuntimeInfoService.refresh")(function* (cwd: string) {
    const generation = getGeneration();
    const next = yield* discoverRuntimes(cwd, cachedEnv);
    if (getGeneration() !== generation) return; // stale probe: drop it
    getState().runtime = [...next];
  });
  return RuntimeInfoService.of({ current: () => getState().runtime, refresh });
};

/**
 * Runtime detection as service state (Slice 5): a synchronous last-known read
 * for the render path and an asynchronous refresh that publishes only while
 * the session generation is unchanged.
 */
export class RuntimeInfoService extends Context.Service<
  RuntimeInfoService,
  {
    /** Synchronous last-known read for render paths. Never awaits. */
    readonly current: () => readonly RuntimeInfo[];
    /** Asynchronous probe; publishes only if the session generation is unchanged. */
    readonly refresh: (cwd: string) => Effect.Effect<void>;
  }
>()("@ftrdotdev/pi-tui/runtime-service/RuntimeInfoService") {
  /** Real layer: platform services + the injected env read + the lifecycle generation. */
  static layer(
    getState: () => FooterState,
    getEnv: (name: string) => string | undefined,
  ): Layer.Layer<
    RuntimeInfoService,
    never,
    | FileSystem.FileSystem
    | Path.Path
    | CP.ChildProcessSpawner.ChildProcessSpawner
    | SessionLifecycleService
  > {
    return Layer.effect(
      RuntimeInfoService,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* CP.ChildProcessSpawner.ChildProcessSpawner;
        const lifecycle = yield* SessionLifecycleService;
        return buildRuntimeInfoService(
          platformRuntimeEnv(fs, spawner, path, getEnv),
          getState,
          () => lifecycle.currentGeneration(),
        );
      }),
    );
  }

  /** Test layer: a scripted env, no platform requirement at all. */
  static readonly layerTest = (
    env: RuntimeEnv,
    getState: () => FooterState,
    getGeneration: () => number,
  ): Layer.Layer<RuntimeInfoService> =>
    Layer.sync(RuntimeInfoService, () => buildRuntimeInfoService(env, getState, getGeneration));
}
