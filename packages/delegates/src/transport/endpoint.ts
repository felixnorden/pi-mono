/* oxlint-disable effecttsgo/node-builtin-import -- a socket path is joined synchronously, before any Effect runtime exists */
import { Effect, Result, Schema, String as EffectString } from "effect";
import * as FileSystem from "effect/FileSystem";
import { basename, join } from "node:path";
import { LogSinkService } from "../runtime/log.ts";

/** The one session address: the session, its directory and the supervisor generation. */
export interface SessionPath {
  readonly sessionId: string;
  /** The session directory the socket lives in; the start sweep reads the same directory. */
  readonly sessionDir: string;
  /** The supervisor's own generation, its pid by default; a restarted supervisor never reuses it. */
  readonly generation: string;
}

/** What one start sweep removed, and why. */
export interface SweepReport {
  readonly staleSockets: readonly string[];
  readonly reclaimedLocks: readonly string[];
}

/** The two address forms one derivation covers. */
export type PlatformKind = "posix" | "win32";

const SOCKET_PREFIX = "pi-delegates";
const SOCKET_SUFFIX = ".sock";
const LOCK_SUFFIX = ".lock";

const currentPlatform = (): PlatformKind => (process.platform === "win32" ? "win32" : "posix");

/**
 * The platform's address form of one derived name. A unix domain socket is the
 * path itself; a Windows socket is a named pipe under `\\.\pipe\`.
 */
export const render = (path: string, platform: PlatformKind): string =>
  platform === "win32" ? `\\\\.\\pipe\\${basename(path, SOCKET_SUFFIX)}` : path;

/**
 * The one socket path: the session id and the supervisor generation, both in
 * the name, so a stale file never collides with a live one and two
 * generations never derive one path.
 */
export const sessionPathFor = (
  path: SessionPath,
  platform: PlatformKind = currentPlatform(),
): string =>
  render(
    join(path.sessionDir, `${SOCKET_PREFIX}-${path.sessionId}-${path.generation}${SOCKET_SUFFIX}`),
    platform,
  );

/** A socket file's name records the pid that bound it; a foreign name records none. */
export const pidOfSocketName = (name: string): number | undefined => {
  if (
    !EffectString.startsWith(name, `${SOCKET_PREFIX}-`) ||
    !EffectString.endsWith(name, SOCKET_SUFFIX)
  ) {
    return undefined;
  }
  const match = /-(\d+)\.sock$/.exec(name);
  if (match?.[1] === undefined) return undefined;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
};

/**
 * A unix socket is readable only by its owner; Windows has no such mode to set.
 * `true` when the socket is restricted or the platform has no mode, `false` when
 * the chmod failed, so the caller can say so rather than assume it.
 */
export const restrictSocket = (
  path: string,
  platform: PlatformKind = currentPlatform(),
): Effect.Effect<boolean, never, FileSystem.FileSystem> =>
  platform === "win32"
    ? Effect.succeed(true)
    : Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs.chmod(path, 0o600).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
      );

/** A live pid answers signal 0; `EPERM` means it exists and belongs to another user. */
export const pidIsAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "EPERM";
  }
};

const lockPidOf = (text: string): number | undefined => {
  const decoded = Schema.decodeResult(Schema.fromJsonString(Schema.Struct({ pid: Schema.Finite })))(
    text,
  );
  if (Result.isFailure(decoded)) return undefined;
  const pid = decoded.success.pid;
  return Number.isSafeInteger(pid) ? pid : undefined;
};

/**
 * One pass over the session and run-store directories: unlink a socket whose
 * recorded pid is dead and reclaim a lock whose pid is dead, each keyed on the
 * same liveness test. A live pid's file is left alone.
 */
export const sweep = (
  dirs: readonly string[],
): Effect.Effect<SweepReport, never, FileSystem.FileSystem | LogSinkService> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const log = yield* LogSinkService;
    const staleSockets: string[] = [];
    const reclaimedLocks: string[] = [];

    const remove = (path: string): Effect.Effect<void> => fs.remove(path).pipe(Effect.ignore);

    for (const dir of dirs) {
      const names = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
      for (const name of names) {
        const path = join(dir, name);
        if (EffectString.endsWith(name, LOCK_SUFFIX)) {
          const text = yield* fs.readFileString(path).pipe(Effect.orElseSucceed(() => undefined));
          if (text === undefined) continue;
          const pid = lockPidOf(text);
          if (pid === undefined || pidIsAlive(pid)) continue;
          yield* remove(path);
          reclaimedLocks.push(path);
          log.write("warn", "lock.reclaimed", { path, pid });
          continue;
        }
        const pid = pidOfSocketName(name);
        if (pid === undefined || pidIsAlive(pid)) continue;
        yield* remove(path);
        staleSockets.push(path);
        log.write("warn", "socket.stale", { path, pid });
      }
    }

    return { staleSockets, reclaimedLocks };
  });
