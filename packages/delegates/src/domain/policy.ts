/* oxlint-disable effecttsgo/node-builtin-import -- the home a `~` expands to and the lexical path resolution a tool applies are read synchronously, with no Effect service for them */
import {
  Array as EffectArray,
  Effect,
  Option,
  Predicate,
  Result,
  String as EffectString,
} from "effect";
import * as FileSystem from "effect/FileSystem";
import * as Glob from "effect/Glob";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import type { ResolvedPolicy } from "../transport/contract.ts";

/**
 * The delegated access policy: what a delegated tool call may reach. The
 * supervisor resolves the roots once and the child evaluates them at the one
 * wrap site, so a denied path never reaches the model (D1, D2, D9).
 */

/** The platform a comparison runs for. Injected so a darwin or win32 row runs on any host (D26). */
export type PlatformKind = "darwin" | "linux" | "win32";

/** The host's platform, in the three kinds this policy distinguishes. */
export const hostPlatform = (): PlatformKind =>
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

/** The home a `~` expands to: one source for a root and for a call's own argument. */
export const hostHome = (): string => homedir();

export const POLICY_ENV_MODES = ["inherit", "allowlist"] as const;

/** How the child's environment is rendered: the host's own, or the allowlist of D22. */
export type PolicyEnvMode = (typeof POLICY_ENV_MODES)[number];

/** The literal a policy root may carry for the supervisor's agent directory (D17). */
export const PATH_ROOT = "<agentDir>";

/** The roots a delegated tool call is compared against. */
export interface PolicyPaths {
  /** Refused roots. A config entry extends the shipped list and never replaces it (D13). */
  readonly deny: readonly string[];
  /** Roots that win over every deny root, from the config or a registered definition (D14). */
  readonly allow: readonly string[];
}

/** The `policy` group: a tool path denylist and the child's environment mode (D9, D15, D22). */
export interface PolicyConfig {
  readonly env: PolicyEnvMode;
  readonly paths: PolicyPaths;
}

// Both brackets, and the brace pair: `Glob` reads an unclosed `[` as a literal, so
// an accepted `[` root would deny nothing (D10, D35).
const GLOB_SYNTAX_MARKS = ["{", "}", "[", "]"] as const;
const hasGlobSyntax = (root: string): boolean =>
  EffectArray.some(GLOB_SYNTAX_MARKS, (mark) => EffectString.includes(root, mark));
const ROOT_DRIVE = /^[A-Za-z]:[\\/]/;
const DRIVE_PREFIX = /^[A-Za-z]:/;

/** `/`-separated text, so one ancestor walk serves every platform. */
const posixForm = (path: string): string => EffectString.replaceAll(path, "\\", "/");

/** Every `<...>` token in a root must be `<agentDir>`; a lone `<` is refused too. */
const tokensAreValid = (root: string): Result.Result<string, string> => {
  let cursor = 0;
  while (true) {
    const open = EffectString.indexOf(root, "<", cursor);
    if (Option.isNone(open)) return Result.succeed(root);
    const close = EffectString.indexOf(root, ">", open.value + 1);
    if (Option.isNone(close)) {
      return Result.fail(`a root cannot hold "<" outside the ${PATH_ROOT} token.`);
    }
    const token = EffectString.slice(root, open.value, close.value + 1);
    if (token !== PATH_ROOT) {
      return Result.fail(`unknown token "${token}"; only ${PATH_ROOT} is resolved.`);
    }
    cursor = close.value + 1;
  }
};

/**
 * Validates one policy root: token-led or absolute, no glob class, no `..`
 * segment and no trailing separator (`/` or `\\`). Every token in the root is
 * checked, not only the first. `Glob` reads malformed syntax as a literal that
 * matches nothing, so a bad entry is refused by name here (D10, D35).
 */
export const parseRoot = (root: string): Result.Result<string, string> => {
  if (root === "") return Result.fail("a root cannot be empty.");
  const tokens = tokensAreValid(root);
  if (Result.isFailure(tokens)) return tokens;
  if (hasGlobSyntax(root)) {
    return Result.fail(`a root cannot hold "{", "}", "[" or "]"; write a literal path.`);
  }
  const slashed = posixForm(root);
  if (EffectString.endsWith(slashed, "/")) {
    return Result.fail(`a root cannot end with "/".`);
  }
  if (EffectArray.some(EffectString.split(slashed, "/"), (segment) => segment === "..")) {
    return Result.fail(`a root cannot hold ".."; name the path you mean.`);
  }
  const rooted =
    EffectString.startsWith(root, "/") ||
    root === "~" ||
    EffectString.startsWith(root, "~/") ||
    root === PATH_ROOT ||
    EffectString.startsWith(root, `${PATH_ROOT}/`) ||
    ROOT_DRIVE.test(root);
  if (!rooted) {
    // `Glob` roots a pattern on `/`, so `**/.env` matches a relative path only and
    // denies nothing. The working form is shown with the leading `/` (D35). A `~`
    // or a token that does not end at a separator (`~user/`, `<agentDir>x`) names a
    // path the expansion would rewrite, so it is refused here too, and a `~` entry is
    // not handed a `/`-rooted form it never meant: `/~user/.ssh/**` would parse and
    // then deny nothing.
    return Result.fail(`a root must be absolute; ${absoluteHint(root)}.`);
  }
  return Result.succeed(root);
};

/**
 * The drive form a drive-relative root is shown (`C:rel/x` means `C:/rel/x`, never
 * `/C:rel/x`, which parses and then matches nothing).
 */
const driveHint = (root: string): string => {
  const letter = EffectString.slice(root, 0, 1);
  const rest = EffectString.slice(root, 2);
  return rest === ""
    ? `a root on a drive starts with "${letter}:/"`
    : `a root on a drive is "${letter}:/<path>", so write "${letter}:/${rest}"`;
};

/**
 * The corrected form a refused root is shown. A `/` prefix is offered only where it
 * names a path someone could mean: `/~user/.ssh/**` parses and then denies nothing,
 * so a `~`, a token or a drive entry gets its own reading instead (D35).
 */
const absoluteHint = (root: string): string =>
  EffectString.startsWith(root, "~")
    ? `a "~" root is "~" or "~/<path>", so write "~/${EffectString.slice(root, 1)}" if you meant a path under the home directory`
    : EffectString.startsWith(root, "<")
      ? `a token root is ${PATH_ROOT} alone or followed by "/", so write "${PATH_ROOT}/<path>"`
      : DRIVE_PREFIX.test(root)
        ? driveHint(root)
        : `write "/${root}" for a path from the file-system root`;

/** What a root's lexical expansion needs: the agent dir, and the home `~` names. */
export interface PolicyRootContext {
  readonly agentDir: string;
  /** The home a `~` root expands to; the host's own unless a caller names one. */
  readonly home?: string | undefined;
}

/** One root, lexically expanded: `<agentDir>` substituted and `~` expanded, with no `realpath` yet. */
export const expandRoot = (root: string, context: PolicyRootContext): string => {
  const home = context.home ?? hostHome();
  const substituted = EffectString.replaceAll(root, PATH_ROOT, context.agentDir);
  return EffectString.startsWith(substituted, "~")
    ? `${home}${EffectString.slice(substituted, 1)}`
    : substituted;
};

/** A policy with no deny root refuses nothing: the host session's registry carries it (D18). */
export const EMPTY_POLICY: ResolvedPolicy = {
  env: "inherit",
  paths: { deny: [], allow: [] },
};

/** Whether this policy can refuse anything at all. */
export const isEmptyPolicy = (policy: ResolvedPolicy): boolean => policy.paths.deny.length === 0;

/**
 * What the policy inspects for each coding tool (D21). `policy.test.ts` fails when
 * `CodingTools.tools` gains a name this table does not classify, so a new tool
 * cannot inherit "never inspected" by accident.
 */
export const TOOL_POLICY: Readonly<Record<string, "path" | "never">> = {
  read: "path",
  write: "path",
  edit: "path",
  // The policy does not inspect a shell's path argument; layer 3's OS sandbox
  // wraps `bash` and enforces the deny roots there (D7).
  bash: "never",
};

/** The path argument a tool will open, when the table says the tool is inspected. */
export const inspectedPath = (tool: string, args: unknown): Option.Option<string> => {
  if (TOOL_POLICY[tool] !== "path") return Option.none();
  const record = Predicate.isObject(args) ? args : {};
  const path = record.path;
  return typeof path === "string" ? Option.some(path) : Option.none();
};

/** The three ways the path policy can refuse a delegated call. */
export type RefusalCause = "root" | "traversal" | "unresolved";

/** Why a delegated call was refused, and which entry refused it. */
export type Decision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      /** The matched entry, or the traversal token; never the call's own path (D19). */
      readonly rule: string;
      /** A root, a `..` whose target does not exist, or a path no ancestor could anchor. */
      readonly cause: RefusalCause;
    };

export const ALLOWED: Decision = { allowed: true };

const refused = (cause: RefusalCause, rule: string): Decision => ({
  allowed: false,
  cause,
  rule,
});

/** The traversal token a refusal names when a `..` cannot be resolved (D12). */
export const TRAVERSAL_RULE = "..";

/**
 * The decision for a call the policy cannot resolve at all, such as one with no
 * execution env: an unresolved path is refused, never allowed by default (D11).
 */
export const UNRESOLVED_DECISION: Decision = refused("unresolved", "unresolved");

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * The argument as the tool reads it: Unicode spaces fold to one space and one
 * leading `@` is stripped, exactly as the durable path tools do (D30). Reading
 * the raw argument would let `@~/.ssh/id_rsa` match no root.
 */
export const normalizeCallPath = (path: string): string => {
  const folded = EffectString.replaceAll(path, UNICODE_SPACES, " ");
  return EffectString.startsWith(folded, "@") ? EffectString.slice(folded, 1) : folded;
};

/**
 * One match form for every path and root (D36): `/` separators, and a drive behind
 * a leading `/`, so `C:\repo\.env` becomes `/c:/repo/.env` and the any-depth
 * `.env` root matches it. Darwin and win32 also fold case, because those
 * filesystems ignore it.
 */
export const toMatchForm = (path: string, platform: PlatformKind): string => {
  const slashed = EffectString.replaceAll(path, "\\", "/");
  const driven = /^[A-Za-z]:\//.test(slashed) ? `/${slashed}` : slashed;
  return platform === "linux" ? driven : EffectString.toLowerCase(driven);
};

/** One compiled glob per distinct root string: a root never changes after it is resolved. */
// oxlint-disable-next-line effecttsgo/experimental-api-usage -- the matcher type, named once for the cache
type CompiledGlob = Glob.Glob;
const compiledRoots = new Map<string, CompiledGlob>();

/** The path itself, then every parent up to the mount root (D37). */
export const ancestorsOf = (path: string): readonly string[] => {
  const parts = EffectString.split(path, "/");
  const found: string[] = [path];
  for (let end = parts.length - 1; end > 0; end -= 1) {
    const parent = EffectArray.join(EffectArray.take(parts, end), "/");
    if (parent !== "" && parent !== path) found.push(parent);
  }
  return found;
};

/** Whether one root matches the target or any of its ancestors (D37). */
export const matchesRoot = (root: string, target: string): boolean =>
  // `dot` stays on: `.env`, `.ssh` and `.aws` are the whole point, and `effect/Glob`
  // is the one matcher the plan measured; our own parseRoot pins what the
  // experimental tag leaves free (D10, D35).
  // oxlint-disable-next-line effecttsgo/experimental-api-usage -- the same matcher, matched once per ancestor
  EffectArray.some(ancestorsOf(target), (ancestor) => Glob.match(compiledRoot(root), ancestor));

/**
 * The compiled form of one root. A root is a fixed string once resolved, so a child
 * compiles each of them once per process instead of once per ancestor per call.
 */
const compiledRoot = (root: string): CompiledGlob => {
  const found = compiledRoots.get(root);
  if (found !== undefined) return found;
  // oxlint-disable-next-line effecttsgo/experimental-api-usage -- `Glob` is the measured matcher, as above
  const made = Glob.make(root, { dot: true });
  compiledRoots.set(root, made);
  return made;
};

const BARE_DRIVE = /^[A-Za-z]:$/;

/** Every ancestor worth asking the filesystem about, nearest first, with the tail it lacks. */
const ancestorsWithRest = (
  form: string,
): readonly { readonly candidate: string; readonly rest: readonly string[] }[] => {
  const parts = EffectString.split(form, "/");
  const found: { readonly candidate: string; readonly rest: readonly string[] }[] = [];
  for (let end = parts.length; end > 0; end -= 1) {
    const candidate = EffectArray.join(EffectArray.take(parts, end), "/");
    if (candidate === "" || BARE_DRIVE.test(candidate)) continue;
    found.push({ candidate, rest: EffectArray.drop(parts, end) });
  }
  // The mount root is the last ancestor that can exist, on either platform.
  found.push({
    candidate: parts[0] === "" ? "/" : `${parts[0]}/`,
    rest: EffectArray.drop(parts, 1),
  });
  // A drive this host does not have still anchors at its own root, so an injected
  // win32 row is refused the same way on a posix host (D26, D36).
  if (BARE_DRIVE.test(parts[0] ?? "")) found.push({ candidate: "/", rest: parts });
  return found;
};

/**
 * A path canonicalised through its longest existing ancestor: `realpath` of the
 * ancestor that exists, with the rest appended. A new file under a symlinked
 * directory is therefore compared where the kernel will write it (D38).
 */
const canonicalPath = (
  absolute: string,
): Effect.Effect<Option.Option<string>, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    for (const { candidate, rest } of ancestorsWithRest(posixForm(absolute))) {
      const real = yield* fs.realPath(candidate).pipe(Effect.option);
      if (Option.isNone(real)) continue;
      if (rest.length === 0) return Option.some(real.value);
      const slashed = posixForm(real.value);
      const base =
        EffectString.length(slashed) > 1 && EffectString.endsWith(slashed, "/")
          ? EffectString.slice(slashed, 0, -1)
          : slashed;
      const root = base === "/" ? "" : base;
      return Option.some(`${root}/${EffectArray.join(rest, "/")}`);
    }
    return Option.none();
  });

const pathApiFor = (platform: PlatformKind) => (platform === "win32" ? win32 : posix);

/**
 * Expand one call's argument the way `NodeExecutionEnv.resolvePath` does before
 * its lexical resolve: `~` and `~/` (plus `~\` on win32), a `file://` URL, and
 * the platform's own path rules. `~user` is deliberately left relative (D30).
 */
const expandCallPath = (path: string, home: string, platform: PlatformKind): string => {
  const normalized = normalizeCallPath(path);
  if (normalized === "~") return home;
  if (
    EffectString.startsWith(normalized, "~/") ||
    (platform === "win32" && EffectString.startsWith(normalized, "~\\"))
  ) {
    return pathApiFor(platform).join(home, EffectString.slice(normalized, 2));
  }
  if (EffectString.startsWith(normalized, "file://")) {
    try {
      return fileURLToPath(normalized, { windows: platform === "win32" });
    } catch {
      // Mirror NodeExecutionEnv.resolvePath: a malformed URL stays an ordinary path.
    }
  }
  return normalized;
};

/** The absolute form of one call's argument, lexically resolved by the platform's path rules. */
const absoluteCallPath = (expanded: string, cwd: string, platform: PlatformKind): string => {
  const pathApi = pathApiFor(platform);
  return pathApi.isAbsolute(expanded) ? pathApi.resolve(expanded) : pathApi.resolve(cwd, expanded);
};

/** The raw joined path for the D12 traversal check, kept before lexical `..` collapse. */
const rawCallPath = (expanded: string, cwd: string, platform: PlatformKind): string => {
  const pathApi = pathApiFor(platform);
  if (pathApi.isAbsolute(expanded)) return expanded;
  const separator = platform === "win32" ? "\\" : "/";
  const cwdEnds = EffectString.endsWith(cwd, "/") || EffectString.endsWith(cwd, "\\");
  return cwdEnds ? `${cwd}${expanded}` : `${cwd}${separator}${expanded}`;
};

const hasParentSegment = (path: string): boolean =>
  EffectArray.some(EffectString.split(posixForm(path), "/"), (segment) => segment === "..");

/** The variants `resolveReadToolPath` tries, in its order, after the exact path. */
const readVariants = (resolved: string): readonly string[] => {
  const narrow = EffectString.replace(resolved, / (AM|PM)\./gi, "\u202F$1.");
  const nfd = EffectString.normalize("NFD")(resolved);
  const curly = EffectString.replace(resolved, /'/g, "\u2019");
  return [resolved, narrow, nfd, curly, EffectString.replace(nfd, /'/g, "\u2019")];
};

/** The first existing `resolveReadToolPath` variant, or the exact path when none exists. */
const resolveReadVariant = (
  resolved: string,
): Effect.Effect<string, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    for (const variant of new Set(readVariants(resolved))) {
      const exists = yield* fs.exists(variant).pipe(Effect.orElseSucceed(() => false));
      if (exists) return variant;
    }
    return resolved;
  });

/** What one call's path resolution needs: the working directory and the platform. */
export interface PolicyCallContext {
  readonly cwd: string;
  readonly platform: PlatformKind;
  /** The home a `~` expands to; a test names its own, so no row reads the host's. */
  readonly home?: string | undefined;
  /** Whether the call is `read`, which retries its fallback path variants (D30). */
  readonly readVariants?: boolean | undefined;
}

/**
 * One call's path, resolved the way the tool will open it: `@` and Unicode spaces
 * normalised, `~` and the cwd expanded with the platform's lexical path rules, then
 * canonicalised. `read` also tries its fallback path variants. A `..` whose raw
 * target does not exist is still refused (D12); the matched target is the path the
 * tool actually opens, not one inferred from kernel traversal (D30).
 */
export const resolvePath = (
  path: string,
  context: PolicyCallContext,
): Effect.Effect<Result.Result<string, Decision>, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const expanded = expandCallPath(path, context.home ?? hostHome(), context.platform);
    if (hasParentSegment(expanded)) {
      const fs = yield* FileSystem.FileSystem;
      const raw = rawCallPath(expanded, context.cwd, context.platform);
      const real = yield* fs.realPath(raw).pipe(Effect.option);
      if (Option.isNone(real)) return Result.fail(refused("traversal", TRAVERSAL_RULE));
    }
    const absolute = absoluteCallPath(expanded, context.cwd, context.platform);
    const resolved = context.readVariants === true ? yield* resolveReadVariant(absolute) : absolute;
    const canonical = yield* canonicalPath(resolved);
    return Option.isSome(canonical)
      ? Result.succeed(toMatchForm(canonical.value, context.platform))
      : Result.fail(refused("unresolved", "unresolved"));
  });

/** The policy's roots, canonicalised once so no call compares a lexical root (D11, D31). */
export const resolveRoots = (
  policy: PolicyConfig,
  context: PolicyRootContext,
): Effect.Effect<ResolvedPolicy, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const canonical = (root: string) => {
      const expanded = expandRoot(root, context);
      return canonicalPath(expanded).pipe(
        // A root whose every ancestor is missing is kept, not dropped (D38).
        Effect.map((found) => Option.getOrElse(found, () => posixForm(expanded))),
      );
    };
    const deny = yield* Effect.forEach(policy.paths.deny, canonical, { concurrency: 1 });
    const allow = yield* Effect.forEach(policy.paths.allow, canonical, { concurrency: 1 });
    return {
      env: policy.env,
      paths: { deny, allow },
    } satisfies ResolvedPolicy;
  });

/** One delegated call as the policy reads it: the tool, and the path the tool will open. */
export interface PolicyRequest {
  readonly tool: string;
  /** The tool's raw `path` argument, before the tool normalises it. */
  readonly path: string;
}

/**
 * Decides one delegated call. Never fails: a filesystem error is a `Decision`, so
 * a call the policy cannot resolve is refused, not allowed (D11).
 */
export const decide = (
  request: PolicyRequest,
  policy: ResolvedPolicy,
  cwd: string,
  platform: PlatformKind,
  home: string = hostHome(),
): Effect.Effect<Decision, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    if (isEmptyPolicy(policy)) return ALLOWED;
    const resolved = yield* resolvePath(request.path, {
      cwd,
      platform,
      home,
      readVariants: request.tool === "read",
    });
    if (Result.isFailure(resolved)) return resolved.failure;
    const target = resolved.success;
    // An allow entry is checked first, so a narrow allow beats a broad deny (D4, D37).
    const allowed = EffectArray.findFirst(policy.paths.allow, (root) =>
      matchesRoot(toMatchForm(root, platform), target),
    );
    if (Option.isSome(allowed)) return ALLOWED;
    const denied = EffectArray.findFirst(policy.paths.deny, (root) =>
      matchesRoot(toMatchForm(root, platform), target),
    );
    return Option.isSome(denied) ? refused("root", denied.value) : ALLOWED;
  });

/** A definition's policy roots as written, before expansion (D39). */
export interface DefinitionRoots {
  readonly deny: readonly string[];
  readonly allow: readonly string[];
}

/** Why a definition's policy cannot ride the run it was launched for. */
export interface PolicyRefusal {
  /** `invalid`: an entry does not parse. `widen`: an allow the parent does not hold. */
  readonly kind: "invalid" | "widen";
  /** The entry the refusal names, never the run's path. */
  readonly rule: string;
  /** Display-only text: the list and index, and the reason. */
  readonly detail: string;
}

/**
 * The policy one run is claimed under: the inherited pair, the definition's deny
 * added, and its allow either added (a top-level launch) or refused when the
 * parent does not already hold it (a nested one) (D23, D29, D39). A deny can never
 * be dropped, because a definition's list only ever extends.
 */
export const launchPolicy = (
  inherited: ResolvedPolicy,
  definition: DefinitionRoots,
  context: PolicyRootContext,
  nested: boolean,
): Effect.Effect<Result.Result<ResolvedPolicy, PolicyRefusal>, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const written: readonly {
      readonly list: "deny" | "allow";
      readonly root: string;
      readonly index: number;
    }[] = [
      ...EffectArray.map(definition.deny, (root, index) => ({
        list: "deny" as const,
        root,
        index,
      })),
      ...EffectArray.map(definition.allow, (root, index) => ({
        list: "allow" as const,
        root,
        index,
      })),
    ];
    for (const entry of written) {
      const parsed = parseRoot(entry.root);
      if (Result.isFailure(parsed)) {
        return Result.fail({
          kind: "invalid",
          rule: entry.root,
          // The index is the entry's place in its own list, never its place in the
          // deny-then-allow union: a person fixes one list at a time.
          detail: `policy.paths.${entry.list}[${entry.index}] "${entry.root}" cannot be used: ${parsed.failure}`,
        });
      }
    }
    const denied = yield* resolveRoots(
      { env: inherited.env, paths: { deny: definition.deny, allow: [] } },
      context,
    );
    const allowed = yield* resolveRoots(
      { env: inherited.env, paths: { deny: [], allow: definition.allow } },
      context,
    );
    const extra = EffectArray.filter(
      allowed.paths.allow,
      (root) => !inherited.paths.allow.includes(root),
    );
    if (nested && extra.length > 0) {
      const rule = extra[0] ?? "";
      return Result.fail({
        kind: "widen",
        rule,
        detail: `The definition's allow entry ${rule} is not in the parent run's allow list; a nested launch cannot widen its policy.`,
      });
    }
    return Result.succeed({
      env: inherited.env,
      paths: {
        deny: [...inherited.paths.deny, ...denied.paths.deny],
        allow: nested ? inherited.paths.allow : [...inherited.paths.allow, ...allowed.paths.allow],
      },
    });
  });
