/* oxlint-disable effecttsgo/node-builtin-import -- the sandbox profile and mount masks are built from the host file system and temp root */
/* oxlint-disable effecttsgo/async-function -- the bwrap mask scan reads a real directory tree asynchronously */
import type { ToolExecutionResult, ToolRegistration } from "@earendil-works/pi-durable";
import { createBashTool } from "@earendil-works/pi-durable/tools";
import { Array as EffectArray, Effect, Option, String as EffectString } from "effect";
import * as FileSystem from "effect/FileSystem";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isEmptyPolicy, matchesRoot, toMatchForm } from "../domain/policy.ts";
import type { ResolvedPolicy } from "../transport/contract.ts";

/**
 * The layer-3 boundary around a delegated `bash` process: macOS uses
 * `sandbox-exec` with a generated seatbelt profile, Linux uses `bwrap` with a
 * fresh tmpfs over each existing denied directory and an empty file over each
 * denied file. A missing sandbox tool refuses the call instead of running an
 * unsandboxed shell.
 */

/** The mask bwrap mounts over one existing path: a fresh tmpfs for a directory or an empty file. */
export interface BashMask {
  readonly path: string;
  readonly kind: "file" | "dir";
}

/** Dependency seams for the sandbox: platform, environment and executable lookup. */
export interface BashSandboxOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly exists?: (path: string) => boolean;
  readonly filesystem?: FileSystem.FileSystem;
}

/** What a policy can use on this host: a command sandbox, unsandboxed, or fail closed. */
export interface BashSandboxPlan {
  readonly kind: "command" | "unsandboxed" | "unavailable";
  readonly reason?: string;
}

const globSyntax = /[*?]/;

const pathExists = (path: string): boolean => existsSync(path);

const posixPath = (value: string): string => EffectString.replaceAll(value, "\\", "/");

/** The executable on PATH, or undefined when no candidate exists. */
const resolveOnPath = (
  name: string,
  env: Readonly<Record<string, string | undefined>>,
  exists: (path: string) => boolean,
): string | undefined => {
  const pathValue = env.PATH ?? "";
  for (const entry of EffectString.split(pathValue, ":")) {
    if (entry === "") continue;
    const candidate = join(entry, name);
    if (exists(candidate)) return candidate;
  }
  return undefined;
};

const shellFor = (exists: (path: string) => boolean): string => {
  for (const candidate of ["/bin/bash", "/usr/bin/bash", "/bin/sh"]) {
    if (exists(candidate)) return candidate;
  }
  return "/bin/sh";
};

/** The sandbox plan for one resolved policy on the current platform. */
export const bashSandboxPlan = (
  policy: ResolvedPolicy,
  options: BashSandboxOptions = {},
): BashSandboxPlan => {
  if (isEmptyPolicy(policy)) return { kind: "unsandboxed" };
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exists = options.exists ?? pathExists;
  if (platform === "darwin") {
    return exists("/usr/bin/sandbox-exec")
      ? { kind: "command" }
      : { kind: "unavailable", reason: "sandbox-exec is not available on this host." };
  }
  if (platform === "linux") {
    return resolveOnPath("bwrap", env, exists) === undefined
      ? { kind: "unavailable", reason: "bwrap is not available on this host." }
      : { kind: "command" };
  }
  return { kind: "unavailable", reason: `The bash sandbox is not supported on ${platform}.` };
};

const escapeRegexChar = (char: string): string =>
  /[\\^$.*+?()[\]{}|]/.test(char) ? `\\${char}` : char;

const segmentRegex = (segment: string): string => {
  let out = "";
  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index] ?? "";
    if (char === "*") out += "[^/]*";
    else if (char === "?") out += "[^/]";
    else if (char === "\\" && index + 1 < segment.length) {
      index += 1;
      out += escapeRegexChar(segment[index] ?? "");
    } else out += escapeRegexChar(char);
  }
  return out;
};

/**
 * A resolved policy root as a seatbelt regex: the root and every descendant,
 * because the policy matches a root against the target or any ancestor.
 */
export const globToRegex = (root: string): string => {
  const absolute = EffectString.startsWith(root, "/");
  const normalized = absolute ? EffectString.slice(root, 1) : root;
  const segments: string[] = [];
  for (const segment of EffectString.split(normalized, "/")) {
    if (segment === "**" && segments[segments.length - 1] === "**") continue;
    segments.push(segment);
  }
  let out = absolute ? "^/" : "^";
  let needSlash = false;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] ?? "";
    const last = index === segments.length - 1;
    if (segment === "**") {
      if (last) {
        if (out === "^/" || out === "^") out += ".*";
        else out += "(/[^/]+)*";
        needSlash = false;
        break;
      }
      if (index === 0) out += "([^/]+/)*";
      else out += "/([^/]+/)*";
      needSlash = false;
      continue;
    }
    if (needSlash) out += "/";
    out += segmentRegex(segment);
    needSlash = true;
  }
  return `${out}(/.*)?$`;
};

const schemeString = (value: string): string =>
  `"${EffectString.replaceAll(EffectString.replaceAll(value, "\\", "\\\\"), '"', '\\"')}"`;

/** The seatbelt profile for one resolved policy: default allow, denies, then allows. */
export const seatbeltProfile = (policy: ResolvedPolicy): string => {
  const lines = ["(version 1)", "(allow default)"];
  for (const root of policy.paths.deny) {
    lines.push(`(deny file-read* file-write* (regex ${schemeString(globToRegex(root))}))`);
  }
  for (const root of policy.paths.allow) {
    lines.push(`(allow file-read* file-write* (regex ${schemeString(globToRegex(root))}))`);
  }
  return EffectArray.join(lines, "\n");
};

const shellQuote = (value: string): string => `'${EffectString.replaceAll(value, "'", "'\\''")}'`;

const quoteCommand = (args: readonly string[]): string =>
  EffectArray.join(EffectArray.map(args, shellQuote), " ");

const seatbeltCommand = (profile: string, command: string, shell: string): string =>
  quoteCommand(["/usr/bin/sandbox-exec", "-p", profile, shell, "-c", command]);

const matchesRootForm = (root: string, target: string): boolean =>
  matchesRoot(toMatchForm(root, "linux"), toMatchForm(target, "linux"));

const allowedBy = (policy: ResolvedPolicy, path: string): boolean =>
  EffectArray.some(policy.paths.allow, (root) => matchesRootForm(root, path));

const deniedBy = (policy: ResolvedPolicy, path: string): boolean =>
  EffectArray.some(policy.paths.deny, (root) => matchesRootForm(root, path));

/** The directory before a root's first wildcard segment, or the root itself when it is literal. */
const scanBaseOf = (root: string): string => {
  if (!globSyntax.test(root)) return root;
  const parts = EffectString.split(root, "/");
  const beforeWildcard: string[] = [];
  for (const part of parts) {
    if (part === "**" || globSyntax.test(part)) break;
    beforeWildcard.push(part);
  }
  const base = EffectArray.join(beforeWildcard, "/");
  return base === "" ? "/" : base;
};

const depthOf = (path: string): number =>
  EffectArray.length(EffectArray.filter(EffectString.split(path, "/"), (part) => part !== ""));

/** Directories bwrap mounts fresh inside the sandbox; host files there are not visible. */
const SKIPPED_SCAN_DIRS = new Set(["proc", "dev"]);

const segmentsOf = (path: string): readonly string[] =>
  EffectArray.filter(EffectString.split(posixPath(path), "/"), (segment) => segment !== "");

const segmentMatches = (pattern: string, value: string): boolean =>
  new RegExp(`^${segmentRegex(pattern)}$`).test(value);

/** Whether a deny root can match a strict descendant of this path. */
const rootCanMatchBelow = (root: string, path: string): boolean => {
  const pattern = segmentsOf(root);
  const actual = segmentsOf(path);
  const walk = (patternIndex: number, actualIndex: number): boolean => {
    if (actualIndex === actual.length) return patternIndex < pattern.length;
    if (patternIndex === pattern.length) return false;
    const segment = pattern[patternIndex] ?? "";
    if (segment === "**")
      return walk(patternIndex + 1, actualIndex) || walk(patternIndex, actualIndex + 1);
    return (
      segmentMatches(segment, actual[actualIndex] ?? "") && walk(patternIndex + 1, actualIndex + 1)
    );
  };
  return walk(0, 0);
};

interface BashMountPlan {
  readonly masks: readonly BashMask[];
  /** Existing allowed paths under a directory mask, bound back after the mask. */
  readonly restores: readonly string[];
}

/**
 * Existing paths under the policy roots that bwrap must mask, and allowed paths
 * under a masked directory that must be bound back after it (allow wins). The
 * scan is recursive so global patterns like `/**\/.env` are covered, and symlinks
 * are not followed. A directory the scan cannot list is masked only when a deny
 * root can match inside it; an allowed path under it is restored. The walk runs
 * in Effect with bounded concurrency.
 */
const bwrapMountPlan = (
  policy: ResolvedPolicy,
): Effect.Effect<BashMountPlan, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const bases = new Map<string, string>();
    for (const root of policy.paths.deny) {
      const base = posixPath(scanBaseOf(root));
      bases.set(base, base);
    }
    const uniqueBases = [...bases.values()].sort((a, b) => a.length - b.length);
    const scanBases: string[] = [];
    for (const base of uniqueBases) {
      if (
        EffectArray.some(
          scanBases,
          (kept) => base === kept || EffectString.startsWith(base, `${kept}/`),
        )
      ) {
        continue;
      }
      scanBases.push(base);
    }
    const denied = new Map<string, "file" | "dir">();
    const allowed = new Set<string>();
    const pending: string[] = [];

    // A literal allow root can sit under an unlistable directory the scan cannot
    // enter, so seed it directly before deciding masks and restores.
    const literalAllows = EffectArray.filter(policy.paths.allow, (root) => !globSyntax.test(root));
    yield* Effect.forEach(
      literalAllows,
      (root) => {
        const path = posixPath(root);
        return Effect.map(fs.lstat(path).pipe(Effect.option), (info) => {
          if (Option.isSome(info)) allowed.add(path);
        });
      },
      { concurrency: 1, discard: true },
    );

    const visit = (path: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const info = yield* fs.lstat(path).pipe(Effect.option);
        if (Option.isNone(info)) return;
        const entry = info.value;
        // A symlink is left to its target's own mask; POLICY canonicalises targets.
        if (entry.type === "SymbolicLink") return;
        const isDirectory = entry.type === "Directory";
        if (allowedBy(policy, path)) {
          allowed.add(path);
          return;
        }
        if (deniedBy(policy, path)) denied.set(path, isDirectory ? "dir" : "file");
        if (!isDirectory) return;
        const children = yield* fs.readDirectory(path).pipe(Effect.option);
        if (Option.isNone(children)) {
          if (
            deniedBy(policy, path) ||
            EffectArray.some(policy.paths.deny, (root) => rootCanMatchBelow(root, path))
          ) {
            denied.set(path, "dir");
          }
          return;
        }
        for (const child of children.value) {
          if (path === "/" && SKIPPED_SCAN_DIRS.has(child)) continue;
          pending.push(path === "/" ? `/${child}` : join(path, child));
        }
      });

    for (const base of scanBases) {
      // A literal file root is its own candidate; a directory root is walked.
      const info = yield* fs.lstat(base).pipe(Effect.option);
      if (Option.isNone(info)) continue;
      const entry = info.value;
      if (entry.type === "SymbolicLink") continue;
      if (entry.type === "Directory") pending.push(base);
      else if (!allowedBy(policy, base) && deniedBy(policy, base)) denied.set(base, "file");
    }

    let cursor = 0;
    while (cursor < pending.length) {
      const batch = pending.slice(cursor, cursor + 16);
      cursor += batch.length;
      yield* Effect.forEach(batch, visit, { concurrency: 16, discard: true });
    }

    const sorted = [...denied.entries()].sort(([a], [b]) => {
      const byDepth = depthOf(a) - depthOf(b);
      if (byDepth !== 0) return byDepth;
      return a < b ? -1 : a > b ? 1 : 0;
    });
    const masks: BashMask[] = [];
    const maskedDirs: string[] = [];
    for (const [path, kind] of sorted) {
      if (allowed.has(path)) continue;
      if (
        EffectArray.some(
          maskedDirs,
          (dir) => path === dir || EffectString.startsWith(path, `${dir}/`),
        )
      ) {
        continue;
      }
      masks.push({ path, kind });
      if (kind === "dir") maskedDirs.push(path);
    }

    const orderedAllowed = [...allowed].sort((a, b) => {
      const byLength = a.length - b.length;
      return byLength !== 0 ? byLength : a < b ? -1 : a > b ? 1 : 0;
    });
    const restores: string[] = [];
    for (const path of orderedAllowed) {
      if (!EffectArray.some(maskedDirs, (dir) => EffectString.startsWith(path, `${dir}/`))) {
        continue;
      }
      if (
        EffectArray.some(
          restores,
          (root) => path === root || EffectString.startsWith(path, `${root}/`),
        )
      ) {
        continue;
      }
      restores.push(path);
    }
    return { masks, restores };
  });

/** The Linux masks for one policy; the allowed paths are restored beside them by `sandboxBashTool`. */
export const bwrapMasks = (
  policy: ResolvedPolicy,
): Effect.Effect<readonly BashMask[], never, FileSystem.FileSystem> =>
  Effect.map(bwrapMountPlan(policy), (plan) => plan.masks);

const linuxCommand = (
  bwrap: string,
  masks: readonly BashMask[],
  restores: readonly string[],
  fileSource: string,
  command: string,
  shell: string,
): string => {
  const args = [
    bwrap,
    "--die-with-parent",
    "--unshare-pid",
    "--bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
  ];
  for (const mask of masks) {
    if (mask.kind === "dir") args.push("--tmpfs", mask.path);
    else args.push("--ro-bind", fileSource, mask.path);
  }
  for (const path of restores) args.push("--bind", path, path);
  args.push("--", shell, "-c", command);
  return quoteCommand(args);
};

const maskSources = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "pi-delegates-mask-"));
  const file = join(dir, "empty-file");
  writeFileSync(file, "");
  process.once("exit", () => {
    rmSync(dir, { recursive: true, force: true });
  });
  return file;
};

const blockedBash = (text: string): ToolExecutionResult => ({
  output: [{ type: "text", text }],
  isError: true,
});

/** A bash tool bound by the OS sandbox, or one that refuses every call when none exists. */
export const sandboxBashTool = (
  policy: ResolvedPolicy,
  options: BashSandboxOptions = {},
): ToolRegistration => {
  const unavailable = (reason: string): ToolRegistration => {
    const base = createBashTool();
    return {
      ...base,
      execute: async () =>
        blockedBash(
          EffectString.trim(
            `The bash sandbox is unavailable on this host; bash did not run. ${reason}`,
          ),
        ),
    };
  };
  const plan = bashSandboxPlan(policy, options);
  if (plan.kind === "unavailable") return unavailable(plan.reason ?? "");
  if (plan.kind === "unsandboxed") return createBashTool();
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? pathExists;
  if (platform === "darwin") {
    const profile = seatbeltProfile(policy);
    const shell = shellFor(exists);
    return createBashTool({
      prepare: (execution) => {
        execution.command = seatbeltCommand(profile, execution.command, shell);
      },
    });
  }
  const env = options.env ?? process.env;
  const bwrap = resolveOnPath("bwrap", env, exists);
  if (bwrap === undefined) return unavailable("bwrap is not available on this host.");
  const filesystem = options.filesystem;
  if (filesystem === undefined) {
    return unavailable("the filesystem service is not available on this host.");
  }
  const shell = shellFor(exists);
  let fileSource: string | undefined;
  const base = createBashTool();
  return {
    ...base,
    execute: async (...args: Parameters<typeof base.execute>) => {
      const plan = await Effect.runPromise(
        bwrapMountPlan(policy).pipe(Effect.provideService(FileSystem.FileSystem, filesystem)),
      );
      const source = EffectArray.some(plan.masks, (mask) => mask.kind === "file")
        ? (fileSource ??= maskSources())
        : "";
      const tool = createBashTool({
        prepare: (execution) => {
          execution.command = linuxCommand(
            bwrap,
            plan.masks,
            plan.restores,
            source,
            execution.command,
            shell,
          );
        },
      });
      return tool.execute(...args);
    },
  };
};
