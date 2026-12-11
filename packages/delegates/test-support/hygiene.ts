/* oxlint-disable effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-string -- imports no Effect module, so the Effect-native form is unavailable */
/** One place the tree broke a composition rule. */
export interface HygieneViolation {
  readonly kind:
    | "node-import"
    | "layer-build"
    | "layer-call"
    | "hand-built-provider"
    | "store-open"
    | "run-task-install"
    | "host-session-graph"
    | "child-delete";
  readonly path: string;
  readonly detail: string;
}

const underSource = (path: string): boolean => path.startsWith("src/");

const isTestFile = (path: string): boolean => path.endsWith(".test.ts");

/** `src/layers.ts` is the one file that builds a layer, so its patterns are its own. */
const buildsLayers = (path: string): boolean => path === "src/layers.ts";

/** The source without comments, so a comment that names a pattern cannot fail the guard. */
const codeOf = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

const nodeImport = /from\s+["']node:/;

const layerBuild = /\bLayer\.build\(/;

const layerCall = /\.layer\(/;

/** Anchored on the arrow, never on the key: a `readonly runtime: SessionRuntime` field is fine. */
const handBuiltProvider = /\bruntime:\s*\(\s*\)\s*=>/;

/** The only modules that may open a durable store: the composition root, the child and the read-only reader. */
const opensAStore = (path: string): boolean =>
  path === "src/layers.ts" || path.startsWith("src/child/") || path === "src/runtime/reader.ts";

/** Either open: the Node file factory, or the storage class over a connection the caller opened. */
const storeOpen = /\bopenNodeSqliteStorage\b|\bSqliteStorage\.open\b/;

/** The one place a run task is installed; its declaration names the function itself. */
const installsRunTasks = (path: string): boolean =>
  path === "src/layers.ts" || path === "src/runtime/extensions.ts";

/** The session graph is the child's; no host module may open it. */
const opensTheSessionGraph = (path: string): boolean =>
  path === "src/layers.ts" || path.startsWith("src/child/");

/** Every way this tree removes a file: the platform helper, node's two, and the FileSystem service. */
const removesAFile = /\bremovePath\b|\bunlink\w*\b|\brm\(|\.remove\(/;

/**
 * The one child module that may unlink: the lock file it took, whose release
 * removes nothing else. The retention pass is the only other owner of a delete.
 */
const releasesItsOwnLock = (path: string): boolean => path === "src/child/lock.ts";

/**
 * Pure: sources in, violations out. No file system, no globs, no allow-list
 * knowledge. Five patterns and the three path rules that scope them.
 */
export const scanHygiene = (
  sources: readonly { readonly path: string; readonly source: string }[],
): readonly HygieneViolation[] => {
  const violations: HygieneViolation[] = [];
  const report = (kind: HygieneViolation["kind"], path: string, detail: string): void => {
    violations.push({ kind, path, detail });
  };

  for (const { path, source } of sources) {
    if (!underSource(path)) continue;
    const code = codeOf(source);
    const test = isTestFile(path);
    if (test) {
      if (nodeImport.test(code)) report("node-import", path, "a test file imports a node: module");
      continue;
    }
    if (buildsLayers(path)) continue;
    if (layerBuild.test(code))
      report("layer-build", path, "only src/layers.ts builds a layer from a file's own scope");
    if (layerCall.test(code)) report("layer-call", path, "a call site asks a module for a layer");
    if (handBuiltProvider.test(code))
      report("hand-built-provider", path, "a provider closure replaces the graph's context");
    if (storeOpen.test(code) && !opensAStore(path))
      report(
        "store-open",
        path,
        "only the composition root, the child and the reader open a store",
      );
    if (/\binstallRunTasks\b/.test(code) && !installsRunTasks(path))
      report("run-task-install", path, "only the child's builder installs a run task");
    if (/\bopenSessionRuntime\b/.test(code) && !opensTheSessionGraph(path))
      report("host-session-graph", path, "the host opens the supervisor graph, never a session");
    if (removesAFile.test(code) && path.startsWith("src/child/") && !releasesItsOwnLock(path))
      report(
        "child-delete",
        path,
        "a child removes nothing; the lock file's own release is the one exception",
      );
  }
  return violations;
};

/** The offenders as one readable line per violation, for a failing assertion. */
export const describeViolations = (violations: readonly HygieneViolation[]): string =>
  violations
    .map((violation) => `${violation.kind}: ${violation.path} — ${violation.detail}`)
    .join("\n");
