import { formatSkillsForPrompt, loadSkills, type Skill } from "@earendil-works/pi-coding-agent";
import { Context, Effect, Layer } from "effect";

/** Where Pi finds skills for one session. */
export interface SkillRoots {
  readonly cwd: string;
  readonly agentDir: string;
  readonly skillPaths: readonly string[];
}

/** `code` is stable (`skill.<problem>`); `detail` names the file. */
export interface SkillDiagnostic {
  readonly code: string;
  readonly detail: string;
}

export interface SkillsService {
  readonly all: () => readonly Skill[];
  readonly find: (name: string) => Skill | undefined;
  readonly resolve: (names: readonly string[]) => readonly Skill[];
  readonly render: (skills: readonly Skill[]) => string;
  /** Scan problems and skills the live catalogue dropped. */
  readonly diagnostics: () => readonly SkillDiagnostic[];
  /** Re-scans the roots; bodies stay uncached. */
  readonly reload: Effect.Effect<void>;
}

const NONE = "(none)";

const namesOf = (skills: readonly Skill[]): string =>
  skills.map((skill) => skill.name).join(", ") || NONE;

interface Scan {
  readonly skills: readonly Skill[];
  readonly diagnostics: readonly SkillDiagnostic[];
}

/** One pass over Pi's roots. It caches the file list, never a body. */
const scan = (roots: SkillRoots | undefined): Scan => {
  if (roots === undefined) return { skills: [], diagnostics: [] };
  const result = loadSkills({
    cwd: roots.cwd,
    agentDir: roots.agentDir,
    skillPaths: [...roots.skillPaths],
    includeDefaults: true,
  });
  return {
    skills: result.skills,
    diagnostics: result.diagnostics.map((entry) => ({
      code: `skill.${entry.type}`,
      detail: `${entry.path ?? "skills"}: ${entry.message}`,
    })),
  };
};

/**
 * The accessors read a closure-held list, so the durable section and tool
 * callbacks stay free of an Effect run; only `reload` scans.
 */
const serviceFor = (roots: SkillRoots | undefined): SkillsService => {
  let scanned = scan(roots);
  let dropped: SkillDiagnostic[] = [];
  const all = (): readonly Skill[] => scanned.skills;
  const find = (name: string): Skill | undefined =>
    scanned.skills.find((skill) => skill.name === name);
  const resolve = (names: readonly string[]): readonly Skill[] => {
    const found: Skill[] = [];
    for (const name of names) {
      const skill = find(name);
      if (skill !== undefined) {
        found.push(skill);
        continue;
      }
      const detail = `Skill "${name}" is not in the catalogue. Available: ${namesOf(all())}.`;
      if (!dropped.some((entry) => entry.detail === detail)) {
        dropped.push({ code: "skill.missing", detail });
      }
    }
    return found;
  };
  const render = (skills: readonly Skill[]): string => formatSkillsForPrompt([...skills]);
  const diagnostics = (): readonly SkillDiagnostic[] => [...dropped, ...scanned.diagnostics];
  const reload = Effect.sync(() => {
    scanned = scan(roots);
    dropped = [];
  });
  return { all, find, resolve, render, diagnostics, reload };
};

/** One catalogue per runtime; per-conversation restriction comes from `ToolkitDoc.skills`. */
export class SkillsCatalogue extends Context.Service<SkillsCatalogue, SkillsService>()(
  "delegates/SkillsCatalogue",
) {
  static layer(roots: SkillRoots): Layer.Layer<SkillsCatalogue> {
    return Layer.effect(
      SkillsCatalogue,
      Effect.sync(() => serviceFor(roots)),
    );
  }

  /** A catalogue over no roots: viewers and tests that never resolve a skill. */
  static readonly empty: Layer.Layer<SkillsCatalogue> = Layer.effect(
    SkillsCatalogue,
    Effect.sync(() => serviceFor(undefined)),
  );
}

/** The one service instance of a catalogue layer, for a runtime that keeps it off Effect. */
export const skillsFrom = (layer: Layer.Layer<SkillsCatalogue>): SkillsService =>
  Effect.runSync(
    Effect.gen(function* () {
      return yield* SkillsCatalogue;
    }).pipe(Effect.provide(layer)),
  );

/** A catalogue over no roots: viewers and tests that never resolve a skill. */
export const emptySkills = (): SkillsService => skillsFrom(SkillsCatalogue.empty);
