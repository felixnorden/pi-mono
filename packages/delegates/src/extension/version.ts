/* oxlint-disable effecttsgo/node-builtin-import -- a synchronous helper or host callback, with no Effect runtime to take Path or FileSystem from */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Option, Schema } from "effect";

export type VersionSignals = {
  readonly durablePin: string | undefined;
  readonly hostResolved: string | undefined;
};

export type VersionVerdict =
  | { readonly kind: "clear"; readonly note?: "unverified" }
  | { readonly kind: "refused"; readonly message: string };

export const VERSION_VERDICT = {
  clear: (note?: "unverified"): VersionVerdict =>
    note === undefined ? { kind: "clear" } : { kind: "clear", note },
  refused: (message: string): VersionVerdict => ({ kind: "refused", message }),
};

/** The manifest fields the version check reads; a malformed field reads as absent. */
const ManifestSchema = Schema.Struct({
  version: Schema.optional(Schema.String),
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  peerDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
type Manifest = typeof ManifestSchema.Type;

/** The nearest `package.json` above a resolved entry. Node blocks most `./package.json` subpaths. */
const manifestPathFor = (entry: string): string | undefined => {
  let directory = dirname(entry);
  for (;;) {
    const candidate = join(directory, "package.json");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
};

/** Reads durable's pinned `@earendil-works/pi-ai` and the host-resolved version. */
export const readVersionSignals = (
  resolve: (specifier: string, parent?: string) => string | undefined,
): VersionSignals => {
  const manifestOf = (entry: string): Manifest | undefined => {
    const path = manifestPathFor(entry);
    if (path === undefined) return undefined;
    try {
      return Option.getOrUndefined(
        Schema.decodeOption(Schema.fromJsonString(ManifestSchema))(readFileSync(path, "utf8")),
      );
    } catch {
      return undefined;
    }
  };
  const readManifest = (specifier: string, parent?: string): Manifest | undefined => {
    const entry = resolve(specifier, parent);
    return entry === undefined ? undefined : manifestOf(entry);
  };
  const piAiPin = (manifest: Manifest | undefined): string | undefined =>
    manifest?.dependencies?.["@earendil-works/pi-ai"] ??
    manifest?.peerDependencies?.["@earendil-works/pi-ai"];

  const hostEntry = resolve("@earendil-works/pi-coding-agent");
  const host = hostEntry === undefined ? undefined : manifestOf(hostEntry);
  const durable = readManifest("@earendil-works/pi-durable");
  const installedPiAi = readManifest("@earendil-works/pi-ai", hostEntry);
  return {
    durablePin: piAiPin(durable) ?? durable?.version,
    hostResolved: installedPiAi?.version ?? piAiPin(host),
  };
};

/** The identity constraint, checked before anything registers. */
export const versionVerdict = (signals: VersionSignals): VersionVerdict => {
  if (signals.durablePin === undefined) {
    return VERSION_VERDICT.clear("unverified");
  }
  if (signals.hostResolved === undefined) {
    return VERSION_VERDICT.clear("unverified");
  }
  if (signals.durablePin === signals.hostResolved) return VERSION_VERDICT.clear();
  return VERSION_VERDICT.refused(
    `@ftrdotdev/pi-delegates needs @earendil-works/pi-ai ${signals.durablePin}, the version pi-durable ` +
      `pins, but the host resolved ${signals.hostResolved}. Run pi update, then reinstall ` +
      `@ftrdotdev/pi-delegates so both packages share one copy.`,
  );
};

/** Resolves a package entry through the installed package graph; ESM, so `import` conditions apply. */
export const resolveFromPackage = (specifier: string, parent?: string): string | undefined => {
  try {
    const resolved =
      parent === undefined
        ? import.meta.resolve(specifier)
        : import.meta.resolve(specifier, pathToFileURL(parent).href);
    return fileURLToPath(resolved);
  } catch {
    return undefined;
  }
};
