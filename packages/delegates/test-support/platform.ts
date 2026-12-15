import { Effect, Layer, ManagedRuntime, PlatformError } from "effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { MergePlatformLayer } from "./layer-kit.ts";

/**
 * One platform runtime for the test tree, so a test file never imports a
 * `node:` module for a temp directory, a file read or a path join. The
 * runtime holds no resource, so nothing has to dispose it.
 */
const platform = ManagedRuntime.make(Layer.empty.pipe(MergePlatformLayer));

const throughFileSystem = <A>(
  use: (fs: FileSystem.FileSystem) => Effect.Effect<A, PlatformError.PlatformError>,
): Promise<A> => platform.runPromise(Effect.flatMap(FileSystem.FileSystem, use));

const throughPath = <A>(use: (path: Path.Path) => A): A =>
  platform.runSync(Effect.map(Path.Path, use));

/** Runs an Effect that needs the test platform's FileSystem service. */
export const runFileSystem = <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem>,
): Promise<A> =>
  platform.runPromise(
    Effect.flatMap(FileSystem.FileSystem, (fs) =>
      Effect.provideService(effect, FileSystem.FileSystem, fs),
    ),
  );

/** The test platform's FileSystem service, for a promise-shaped tool that runs an Effect scan. */
export const fileSystemService = (): Promise<FileSystem.FileSystem> =>
  throughFileSystem((fs) => Effect.succeed(fs));

/** A fresh directory under the host's temp root. */
export const makeTempDir = (prefix: string): Promise<string> =>
  throughFileSystem((fs) => fs.makeTempDirectory({ prefix }));

/** Creates the directory and every missing parent. */
export const makeDir = (path: string): Promise<void> =>
  throughFileSystem((fs) => fs.makeDirectory(path, { recursive: true }));

/** Writes one file, replacing what was there. */
export const writeText = (path: string, contents: string): Promise<void> =>
  throughFileSystem((fs) => fs.writeFileString(path, contents));

/** Reads one file as UTF-8 text. */
export const readText = (path: string): Promise<string> =>
  throughFileSystem((fs) => fs.readFileString(path));

/** The names in one directory. */
export const readDir = (path: string): Promise<readonly string[]> =>
  throughFileSystem((fs) => fs.readDirectory(path));
/** The names in one directory, with the kind of each entry. */
export const dirEntries = (
  path: string,
): Promise<readonly { name: string; directory: boolean }[]> =>
  throughFileSystem((fs) =>
    Effect.gen(function* () {
      const names = yield* fs.readDirectory(path);
      const entries = yield* Effect.forEach(
        names,
        (name) =>
          Effect.map(fs.stat(join(path, name)), (info) => ({
            name,
            directory: info.type === "Directory",
          })),
        { concurrency: 1 },
      );
      return entries;
    }),
  );

/** Removes a file or a directory tree; a missing path is not an error. */
export const removePath = (path: string): Promise<void> =>
  throughFileSystem((fs) => fs.remove(path, { recursive: true, force: true }));

/** Whether the path exists. */
export const existsPath = (path: string): Promise<boolean> =>
  throughFileSystem((fs) => fs.exists(path));

/** Creates one symbolic link at `path`, pointing at `target`. */
export const symlinkTo = (target: string, path: string): Promise<void> =>
  throughFileSystem((fs) => fs.symlink(target, path));

/** One path from its parts, with the platform's separator rules. */
export const join = (...parts: readonly string[]): string =>
  throughPath((path) => path.join(...parts));

/** Sets one path's permission bits. */
export const chmodPath = (path: string, mode: number): Promise<void> =>
  throughFileSystem((fs) => fs.chmod(path, mode));

/** The permission bits a path carries, without the file-type bits. */
export const modeOf = (path: string): Promise<number> =>
  throughFileSystem((fs) => Effect.map(fs.stat(path), (info) => info.mode & 0o777));

/** The path of `to` seen from `from`. */
export const relativePath = (from: string, to: string): string =>
  throughPath((path) => path.relative(from, to));

/** One path resolved to its canonical absolute form, as `realpath` reports it. */
export const realPath = (path: string): Promise<string> =>
  throughFileSystem((fs) => fs.realPath(path));
