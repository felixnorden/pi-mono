import {
  Array as EffectArray,
  Duration,
  Effect,
  Fiber,
  Option,
  Path,
  Stream,
  String as EffectString,
} from "effect";
import * as FileSystem from "effect/FileSystem";
import * as CP from "effect/process";
import { isNonEmptyString } from "./utils.ts";

/** The version probe's fixed time cap (parity with the old `execFile` call). */
const VERSION_TIMEOUT_MS = Duration.millis(2500);
/** D18: the same 64 KiB size the old `maxBuffer` used; over the cap the head is parsed. */
const MAX_STDOUT_BYTES = 64 * 1024;

export interface RuntimeInfo {
  name: string;
  version?: string;
}

interface RuntimeDef {
  name: string;
  files: readonly string[];
  folders?: readonly string[];
  extensions?: readonly string[];
  env?: string;
  versionCommand?: { cmd: string; args?: string[]; pattern?: RegExp };
}

const RUNTIMES: readonly RuntimeDef[] = [
  {
    name: "nodejs",
    files: ["package.json", ".nvmrc", ".node-version"],
    versionCommand: { cmd: "node", args: ["--version"], pattern: /v(\d+\.\d+\.\d+)/ },
  },
  {
    name: "rust",
    files: ["Cargo.toml"],
    versionCommand: { cmd: "rustc", args: ["--version"], pattern: /rustc\s+(\d+\.\d+\.\d+)/ },
  },
  {
    name: "go",
    files: ["go.mod"],
    versionCommand: { cmd: "go", args: ["version"], pattern: /go(\d+\.\d+\.\d+)/ },
  },
  {
    name: "python",
    files: ["pyproject.toml", "requirements.txt", "setup.py", "Pipfile", ".python-version"],
    versionCommand: { cmd: "python3", args: ["--version"], pattern: /Python\s+(\d+\.\d+\.\d+)/ },
  },
  {
    name: "ruby",
    files: ["Gemfile", ".ruby-version"],
    versionCommand: { cmd: "ruby", args: ["--version"], pattern: /ruby\s+(\d+\.\d+\.\d+)/ },
  },
  {
    name: "java",
    files: ["pom.xml", "build.gradle", "build.gradle.kts", ".java-version"],
    versionCommand: { cmd: "java", args: ["-version"], pattern: /version\s+"(\d+\.\d+[\d.]*)"/ },
  },
  {
    name: "swift",
    files: ["Package.swift"],
    versionCommand: { cmd: "swift", args: ["--version"], pattern: /Swift\s+(\d+\.\d+)/ },
  },
  { name: "kotlin", files: ["build.gradle.kts", "settings.gradle.kts"] },
  { name: "cpp", files: ["CMakeLists.txt", "Makefile"] },
  { name: "c", files: ["Makefile", "CMakeLists.txt"] },
  {
    name: "deno",
    files: ["deno.json", "deno.jsonc", "deno.lock"],
    versionCommand: { cmd: "deno", args: ["--version"], pattern: /deno\s+(\d+\.\d+\.\d+)/ },
  },
  {
    name: "bun",
    files: ["bun.lock", "bun.lockb"],
    versionCommand: { cmd: "bun", args: ["--version"], pattern: /(\d+\.\d+\.\d+)/ },
  },
  {
    name: "php",
    files: ["composer.json"],
    versionCommand: { cmd: "php", args: ["--version"], pattern: /PHP\s+(\d+\.\d+\.\d+)/ },
  },
  {
    name: "haskell",
    files: ["stack.yaml", "cabal.project", ".cabal"],
    versionCommand: { cmd: "ghc", args: ["--version"], pattern: /(\d+\.\d+\.\d+)/ },
  },
  {
    name: "julia",
    files: ["Project.toml", "Manifest.toml"],
    versionCommand: { cmd: "julia", args: ["--version"], pattern: /julia\s+(\d+\.\d+\.\d+)/ },
  },
  {
    name: "lua",
    files: ["stylua.toml", ".luarc.json"],
    versionCommand: { cmd: "lua", args: ["-v"], pattern: /Lua\s+(\d+\.\d+)/ },
  },
  {
    name: "elixir",
    files: ["mix.exs"],
    versionCommand: { cmd: "elixir", args: ["--version"], pattern: /Elixir\s+(\d+\.\d+\.\d+)/ },
  },
  { name: "erlang", files: ["rebar.config", "erlang.mk"] },
  {
    name: "gleam",
    files: ["gleam.toml"],
    versionCommand: { cmd: "gleam", args: ["--version"], pattern: /gleam\s+(\d+\.\d+\.\d+)/ },
  },
  {
    name: "crystal",
    files: ["shard.yml"],
    versionCommand: { cmd: "crystal", args: ["--version"], pattern: /Crystal\s+(\d+\.\d+\.\d+)/ },
  },
  {
    name: "dart",
    files: ["pubspec.yaml"],
    versionCommand: {
      cmd: "dart",
      args: ["--version"],
      pattern: /Dart\s+SDK\s+version:\s+(\d+\.\d+\.\d+)/,
    },
  },
  { name: "nim", files: ["nim.cfg", ".nimble"] },
  {
    name: "zig",
    files: ["build.zig"],
    versionCommand: { cmd: "zig", args: ["version"], pattern: /(\d+\.\d+\.\d+)/ },
  },
  { name: "ocaml", files: [".opam", "dune", "dune-project"] },
  { name: "clojure", files: ["project.clj", "deps.edn"] },
  { name: "scala", files: ["build.sbt", ".scala", ".metals"] },
  { name: "perl", files: ["Makefile.PL", "cpanfile"] },
  { name: "r", files: [".Rproj", "DESCRIPTION"] },
  { name: "elm", files: ["elm.json"] },
  { name: "haxe", files: ["haxelib.json", ".haxerc"] },
  { name: "vagrant", files: ["Vagrantfile"] },
  { name: "terraform", files: ["main.tf", "variables.tf"], folders: [".terraform"] },
  { name: "helm", files: ["Chart.yaml", "helmfile.yaml"] },
  { name: "solidity", files: [], extensions: [".sol"] },
  { name: "fortran", files: ["fpm.toml"], extensions: [".f", ".f90", ".f95"] },
  { name: "mojo", files: [], extensions: [".mojo"] },
  { name: "red", files: [], extensions: [".red", ".reds"] },
  { name: "raku", files: ["META6.json"], extensions: [".raku", ".rakumod"] },
  { name: "purescript", files: ["spago.dhall", "spago.yaml"] },
  { name: "fennel", files: [], extensions: [".fnl"] },
  { name: "odin", files: [], extensions: [".odin"] },
  { name: "v", files: ["v.mod", "vpkg.json"], extensions: [".v"] },
  { name: "xmake", files: ["xmake.lua"] },
  { name: "gradle", files: ["build.gradle", "build.gradle.kts"], folders: ["gradle"] },
  { name: "maven", files: ["pom.xml"] },
  { name: "cmake", files: ["CMakeLists.txt", "CMakeCache.txt"] },
  { name: "meson", files: ["meson.build"], env: "MESON_DEVENV" },
  { name: "nix", files: ["flake.nix", "shell.nix"], env: "IN_NIX_SHELL" },
  { name: "guix", files: [], env: "GUIX_ENVIRONMENT" },
  { name: "conda", files: [], env: "CONDA_DEFAULT_ENV" },
  { name: "pixi", files: ["pixi.toml", "pixi.lock"], env: "PIXI_ENVIRONMENT_NAME" },
  { name: "spack", files: [], env: "SPACK_ENV" },
  { name: "pulumi", files: ["Pulumi.yaml", "Pulumi.yml"] },
  { name: "typst", files: ["template.typ"], extensions: [".typ"] },
  { name: "buf", files: ["buf.yaml", "buf.gen.yaml", "buf.work.yaml"] },
  { name: "dotnet", files: [".csproj", ".fsproj", "global.json", "Directory.Build.props"] },
  { name: "cobol", files: [], extensions: [".cbl", ".cob"] },
];
// ---------------------------------------------------------------------------
// RuntimeEnv — the boundary this module owns: marker matching, the marker
// fingerprint and the version probe. The table above stays pure data, and
// discovery is one loop over it (D9).
// ---------------------------------------------------------------------------

export interface RuntimeEnv {
  readonly matches: (cwd: string, def: RuntimeDef) => Effect.Effect<boolean>;
  readonly fingerprint: (cwd: string, def: RuntimeDef) => Effect.Effect<string>;
  readonly version: (def: RuntimeDef, cwd: string) => Effect.Effect<string | undefined>;
}

/** The directory listing, or `[]` when the directory cannot be read. */
const readDirectory = (fs: FileSystem.FileSystem, dir: string): Effect.Effect<readonly string[]> =>
  fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));

/** True when the path exists; an unreadable path is a non-match, not a failure. */
const exists = (fs: FileSystem.FileSystem, path: string): Effect.Effect<boolean> =>
  fs.exists(path).pipe(Effect.orElseSucceed(() => false));

/** Every runtime that matches `cwd`, in table order (D9: one loop). */
export const discoverRuntimes = Effect.fnUntraced(function* (cwd: string, env: RuntimeEnv) {
  const matches: RuntimeInfo[] = [];
  for (const def of RUNTIMES) {
    if (!(yield* env.matches(cwd, def))) continue;
    const version = yield* env.version(def, cwd);
    matches.push({ name: def.name, ...(version === undefined ? {} : { version }) });
  }
  return matches;
});

/** The production env over the platform services and two injected primitives (D19). */
export const platformRuntimeEnv = (
  fs: FileSystem.FileSystem,
  spawner: CP.ChildProcessSpawner.ChildProcessSpawner["Service"],
  path: Path.Path,
  getEnv: (name: string) => string | undefined,
): RuntimeEnv => ({
  matches: Effect.fnUntraced(function* (cwd: string, def: RuntimeDef) {
    // One env read: an empty name means "no environment marker" either way.
    const envValue = isNonEmptyString(def.env) ? getEnv(def.env) : undefined;
    if (isNonEmptyString(envValue)) return true;
    for (const file of def.files) {
      if (yield* exists(fs, path.join(cwd, file))) return true;
    }
    for (const folder of def.folders ?? []) {
      if (yield* exists(fs, path.join(cwd, folder))) return true;
    }
    if (def.extensions !== undefined && def.extensions.length > 0) {
      const entries = yield* readDirectory(fs, cwd);
      const extensions = def.extensions ?? [];
      if (
        EffectArray.some(entries, (entry) =>
          EffectArray.some(extensions, (ext) => EffectString.endsWith(entry, ext)),
        )
      ) {
        return true;
      }
    }
    return false;
  }),
  fingerprint: Effect.fnUntraced(function* (cwd: string, def: RuntimeDef) {
    const parts: string[] = [];
    for (const file of def.files) {
      const info = yield* Effect.option(fs.stat(path.join(cwd, file)));
      if (Option.isNone(info)) continue;
      // `Option.none` means the platform reports no mtime; the old
      // `statSync(f).mtimeMs` read is `Date.getTime()` when present.
      const mtime = Option.match(info.value.mtime, {
        onNone: () => 0,
        onSome: (date) => date.getTime(),
      });
      parts.push(`${file}:${mtime}`);
    }
    // A present-but-empty list matches nothing, so only a non-empty one makes the
    // directory listing part of the fingerprint.
    if (
      (def.extensions !== undefined && def.extensions.length > 0) ||
      (def.folders !== undefined && def.folders.length > 0)
    ) {
      const entries = yield* readDirectory(fs, cwd);
      parts.push(...entries.slice().sort());
    }
    const envValue = def.env === undefined ? undefined : getEnv(def.env);
    if (isNonEmptyString(envValue)) parts.push(`${def.env}=${envValue}`);
    return EffectArray.join(parts, "\0");
  }),
  version: Effect.fnUntraced(
    function* (def: RuntimeDef, cwd: string) {
      const command = def.versionCommand;
      if (command === undefined) return undefined;
      // One run: drain both pipes (an unread pipe blocks a chatty child), keep
      // the head of stdout, then read the exit code. `execFile` rejected on a
      // non-zero exit and the old `catch` made that "no version"; the platform
      // string helper ignores the code, so the check is explicit here.
      const output = yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            CP.ChildProcess.make(command.cmd, command.args ?? [], { cwd }),
          );
          const stderrDrain = yield* Stream.runDrain(handle.stderr).pipe(Effect.forkChild);
          const kept: Uint8Array[] = [];
          let keptBytes = 0;
          yield* Stream.runForEach(handle.stdout, (chunk) =>
            Effect.sync(() => {
              const room = MAX_STDOUT_BYTES - keptBytes;
              if (room <= 0) return; // over the cap: keep draining, keep nothing
              const piece = chunk.length <= room ? chunk : chunk.subarray(0, room);
              kept.push(piece);
              keptBytes += piece.length;
            }),
          );
          const exitCode = yield* handle.exitCode;
          yield* Fiber.join(stderrDrain);
          if (exitCode !== 0) return undefined;
          const bytes = new Uint8Array(keptBytes);
          let offset = 0;
          for (const piece of kept) {
            bytes.set(piece, offset);
            offset += piece.length;
          }
          return new TextDecoder().decode(bytes);
        }),
      );
      if (output === undefined) return undefined;
      if (command.pattern !== undefined)
        return Option.getOrUndefined(
          Option.map(EffectString.match(output, command.pattern), (matches) => matches[1]),
        );
      return EffectString.trim(output) || undefined;
    },
    Effect.timeoutOption(VERSION_TIMEOUT_MS),
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  ),
});
