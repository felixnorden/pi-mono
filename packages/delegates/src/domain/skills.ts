import { Array as Arr, Context, Effect, Layer, Option, Schema, String as Str } from "effect";

/**
 * The metadata a skill needs to resolve and render. The body stays on disk and
 * is read by the child's read tool, so the catalogue never carries it.
 */
export const SkillRecord = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  filePath: Schema.String,
  baseDir: Schema.String,
  disableModelInvocation: Schema.Boolean,
});
export type Skill = typeof SkillRecord.Type;

/** `code` is stable (`skill.<problem>`); `detail` names the file. */
export interface SkillDiagnostic {
  readonly code: string;
  readonly detail: string;
}

/** One scan result: the metadata the catalogue holds and the problems it saw. */
export interface SkillScan {
  readonly skills: readonly Skill[];
  readonly diagnostics: readonly SkillDiagnostic[];
}

/**
 * The host provides the catalogue metadata. A source function lets a host rescan
 * on `reload`; a fixed scan is enough for one session's snapshot.
 */
export type SkillsSource = SkillScan | (() => SkillScan);

export const EMPTY_SKILL_SCAN: SkillScan = { skills: [], diagnostics: [] };

/** The session's skill catalogue; the source supplies metadata, never a body. */
export class SkillsCatalogue extends Context.Service<
  SkillsCatalogue,
  {
    readonly all: () => readonly Skill[];
    readonly find: (name: string) => Skill | undefined;
    readonly resolve: (names: readonly string[]) => readonly Skill[];
    readonly render: (skills: readonly Skill[]) => string;
    /** Scan problems and skills the live catalogue dropped. */
    readonly diagnostics: Effect.Effect<readonly SkillDiagnostic[]>;
    /** Re-reads the source; bodies stay uncached. It cannot fail, so it hands back diagnostics. */
    readonly reload: Effect.Effect<readonly SkillDiagnostic[]>;
  }
>()("@ftrdotdev/pi-delegates/domain/skills/SkillsCatalogue") {
  /**
   * The catalogue value itself, for a caller in promise-land with no context:
   * a test that asserts on the getters. Everywhere else, provide `SkillsCatalogueLayer`.
   */
  static make(source?: SkillsSource): SkillsCatalogue["Service"] {
    return serviceFor(source);
  }
}
export const SkillsCatalogueLayer = (source?: SkillsSource): Layer.Layer<SkillsCatalogue> =>
  Layer.sync(SkillsCatalogue, () => SkillsCatalogue.make(source));

const NONE = "(none)";

const namesOf = (skills: readonly Skill[]): string =>
  Arr.join(
    Arr.map(skills, (skill) => skill.name),
    ", ",
  ) || NONE;

const escapeXml = (value: string): string =>
  Str.replace(
    Str.replace(
      Str.replace(Str.replace(Str.replace(value, /&/g, "&amp;"), /</g, "&lt;"), />/g, "&gt;"),
      /"/g,
      "&quot;",
    ),
    /'/g,
    "&apos;",
  );

/**
 * Formats the declared skills for a child's system prompt. The text is Pi's
 * `formatSkillsForPrompt` output, kept local because the child cannot import the
 * host package; only the metadata crosses, never a skill body.
 */
const formatSkillsForPrompt = (skills: readonly Skill[]): string => {
  const visible = Arr.filter(skills, (skill) => !skill.disableModelInvocation);
  if (visible.length === 0) return "";
  const lines = [
    "\n\nThe following skills provide specialized instructions for specific tasks.",
    "Use the read tool to load a skill's file when the task matches its description.",
    "Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
    "",
    "<available_skills>",
  ];
  for (const skill of visible) {
    lines.push("  <skill>");
    lines.push(`    <name>${escapeXml(skill.name)}</name>`);
    lines.push(`    <description>${escapeXml(skill.description)}</description>`);
    lines.push(`    <location>${escapeXml(skill.filePath)}</location>`);
    lines.push("  </skill>");
  }
  lines.push("</available_skills>");
  return Arr.join(lines, "\n");
};

const sourceOf = (source: SkillsSource | undefined): (() => SkillScan) =>
  typeof source === "function" ? source : () => source ?? EMPTY_SKILL_SCAN;

/**
 * The getters read a closure-held list, so the durable section and tool
 * callbacks stay free of an Effect run; the two operations are Effects, and only
 * `reload` reads the source again.
 */
const serviceFor = (source: SkillsSource | undefined): SkillsCatalogue["Service"] => {
  const read = sourceOf(source);
  let scanned = read();
  let dropped: SkillDiagnostic[] = [];
  const all = (): readonly Skill[] => scanned.skills;
  const find = (name: string): Skill | undefined =>
    Option.getOrUndefined(Arr.findFirst(scanned.skills, (skill) => skill.name === name));
  const resolve = (names: readonly string[]): readonly Skill[] => {
    const found: Skill[] = [];
    for (const name of names) {
      const skill = find(name);
      if (skill !== undefined) {
        found.push(skill);
        continue;
      }
      const detail = `Skill "${name}" is not in the catalogue. Available: ${namesOf(all())}.`;
      if (!Arr.some(dropped, (entry) => entry.detail === detail)) {
        dropped.push({ code: "skill.missing", detail });
      }
    }
    return found;
  };
  const render = (skills: readonly Skill[]): string => formatSkillsForPrompt(skills);
  const diagnosticsOf = (): readonly SkillDiagnostic[] => [...dropped, ...scanned.diagnostics];
  const diagnostics: Effect.Effect<readonly SkillDiagnostic[]> = Effect.sync(diagnosticsOf);
  const reload: Effect.Effect<readonly SkillDiagnostic[]> = Effect.sync(() => {
    scanned = read();
    dropped = [];
    return diagnosticsOf();
  });
  return { all, find, resolve, render, diagnostics, reload };
};
