import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The packages that must resolve to exactly one realpath across the workspace. */
export const SHARED_PACKAGES = [
  "@earendil-works/pi-ai",
  "@earendil-works/pi-schema",
  "@earendil-works/pi-codemode",
  "@earendil-works/chord",
] as const;

export interface SharedCopy {
  readonly name: string;
  readonly version: string;
  readonly realPath: string;
}

const readInstalled = (installRoot: string, name: string): SharedCopy | undefined => {
  const dir = join(installRoot, name);
  try {
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
      readonly version?: string;
    };
    return {
      name,
      version: manifest.version ?? "unknown",
      realPath: realpathSync(dir),
    };
  } catch {
    return undefined;
  }
};

const inspectInstallRoot = (installRoot: string, found: Map<string, SharedCopy[]>): void => {
  for (const name of SHARED_PACKAGES) {
    const copy = readInstalled(installRoot, name);
    if (copy === undefined) continue;
    const copies = found.get(name) ?? [];
    if (copies.some((existing) => existing.realPath === copy.realPath)) continue;
    copies.push(copy);
    copies.sort((left, right) => left.realPath.localeCompare(right.realPath));
    found.set(name, copies);
  }
};

const collectInstallRoots = (installRoot: string, roots: Set<string>): void => {
  let entries;
  try {
    entries = readdirSync(installRoot, { withFileTypes: true });
  } catch {
    return;
  }
  const packageDirs: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const path = join(installRoot, entry.name);
    if (entry.name.startsWith("@")) {
      try {
        for (const scoped of readdirSync(path, { withFileTypes: true })) {
          packageDirs.push(join(path, scoped.name));
        }
      } catch {
        // Not a scope directory.
      }
      continue;
    }
    packageDirs.push(path);
  }
  for (const packageDir of packageDirs) {
    try {
      const parent = dirname(realpathSync(packageDir));
      roots.add(basename(parent).startsWith("@") ? dirname(parent) : parent);
    } catch {
      // A dangling link or a file: ignore.
    }
  }
};

/**
 * Walks the resolution roots the workspace actually uses. Dot-directories are
 * skipped, so Bun's shared `.bun` cache is not mistaken for an installed copy:
 * it keeps one build per version ever resolved, including stale versions.
 * Install roots reached by a workspace symlink are inspected afterwards, which
 * is how a shared transitive dependency (pi-codemode via pi-durable) is seen.
 */
const walk = (
  dir: string,
  found: Map<string, SharedCopy[]>,
  visited: Set<string>,
  installRoots: Set<string>,
): void => {
  let real: string;
  try {
    real = realpathSync(dir);
  } catch {
    return;
  }
  if (visited.has(real)) return;
  visited.add(real);

  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    let isDirectory: boolean;
    try {
      isDirectory = statSync(path).isDirectory();
    } catch {
      continue;
    }
    if (!isDirectory) continue;
    if (entry.name === "node_modules") {
      inspectInstallRoot(path, found);
      collectInstallRoots(path, installRoots);
    }
    walk(path, found, visited, installRoots);
  }
};

/** Every installed copy under `root`, deduped by realpath. */
export const findSharedCopies = (root: string): ReadonlyMap<string, readonly SharedCopy[]> => {
  const found = new Map<string, SharedCopy[]>();
  const installRoots = new Set<string>();
  walk(root, found, new Set(), installRoots);
  for (const installRoot of installRoots) inspectInstallRoot(installRoot, found);
  return found;
};

/** The failure text for duplicate copies; empty when each package has one realpath. */
export const formatDuplicateReport = (
  copies: ReadonlyMap<string, readonly SharedCopy[]>,
): string => {
  const lines: string[] = [];
  for (const name of SHARED_PACKAGES) {
    const found = copies.get(name) ?? [];
    if (found.length <= 1) continue;
    lines.push(`Duplicate copies of ${name}:`);
    for (const copy of found) lines.push(`  - ${copy.version} at ${copy.realPath}`);
  }
  return lines.join("\n");
};

const formatMissingReport = (copies: ReadonlyMap<string, readonly SharedCopy[]>): string => {
  const missing = SHARED_PACKAGES.filter((name) => (copies.get(name) ?? []).length === 0);
  if (missing.length === 0) return "";
  return `Missing shared packages: ${missing.join(", ")}. Run bun install at the workspace root.`;
};

export const checkDependencyIdentity = async (
  root: string,
): Promise<{ readonly ok: boolean; readonly report: string }> => {
  const copies = findSharedCopies(root);
  const report = [formatDuplicateReport(copies), formatMissingReport(copies)]
    .filter((part) => part !== "")
    .join("\n");
  return { ok: report === "", report };
};

if (import.meta.main) {
  const result = await checkDependencyIdentity(fileURLToPath(new URL("../../..", import.meta.url)));
  if (!result.ok) {
    console.error(result.report);
    process.exit(1);
  }
  console.log("One realpath per shared package.");
}
