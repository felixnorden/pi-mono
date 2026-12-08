import { formatSkillsForPrompt, loadSkills, type Skill } from "@earendil-works/pi-coding-agent";
import { Array as EffectArray, Context, Effect, Layer, Option } from "effect";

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

/** The session's skill catalogue: the seam layer scans once when it is built. */
export class SkillsCatalogue extends Context.Service<
  SkillsCatalogue,
  {
    readonly all: () => readonly Skill[];
    readonly find: (name: string) => Skill | undefined;
    readonly resolve: (names: readonly string[]) => readonly Skill[];
    readonly render: (skills: readonly Skill[]) => string;
    /** Scan problems and skills the live catalogue dropped. */
    readonly diagnostics: Effect.Effect<readonly SkillDiagnostic[]>;
    /** Re-scans the roots; bodies stay uncached. It cannot fail, so it hands back diagnostics. */
    readonly reload: Effect.Effect<readonly SkillDiagnostic[]>;
  }
>()("@ftrdotdev/pi-delegates/domain/skills/SkillsCatalogue") {
  /**
   * The catalogue value itself, for a caller in promise-land with no context:
   * `openReadOnlyRuntime` and a test that asserts on the getters. Everywhere else,
   * provide `layer`.
   */
  static make(roots?: SkillRoots): SkillsCatalogue["Service"] {
    return serviceFor(roots);
  }

  /** One scan per build; a dropped skill keeps its diagnostic for the next reload. */
  static layer(roots: SkillRoots): Layer.Layer<SkillsCatalogue> {
    return Layer.sync(SkillsCatalogue, () => SkillsCatalogue.make(roots));
  }
}

const NONE = "(none)";

const namesOf = (skills: readonly Skill[]): string =>
  EffectArray.join(
    EffectArray.map(skills, (skill) => skill.name),
    ", ",
  ) || NONE;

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
    diagnostics: EffectArray.map(result.diagnostics, (entry) => ({
      code: `skill.${entry.type}`,
      detail: `${entry.path ?? "skills"}: ${entry.message}`,
    })),
  };
};

/**
 * The getters read a closure-held list, so the durable section and tool
 * callbacks stay free of an Effect run; the two operations are Effects, and only
 * `reload` scans.
 */
const serviceFor = (roots: SkillRoots | undefined): SkillsCatalogue["Service"] => {
  let scanned = scan(roots);
  let dropped: SkillDiagnostic[] = [];
  const all = (): readonly Skill[] => scanned.skills;
  const find = (name: string): Skill | undefined =>
    Option.getOrUndefined(EffectArray.findFirst(scanned.skills, (skill) => skill.name === name));
  const resolve = (names: readonly string[]): readonly Skill[] => {
    const found: Skill[] = [];
    for (const name of names) {
      const skill = find(name);
      if (skill !== undefined) {
        found.push(skill);
        continue;
      }
      const detail = `Skill "${name}" is not in the catalogue. Available: ${namesOf(all())}.`;
      if (!EffectArray.some(dropped, (entry) => entry.detail === detail)) {
        dropped.push({ code: "skill.missing", detail });
      }
    }
    return found;
  };
  const render = (skills: readonly Skill[]): string => formatSkillsForPrompt([...skills]);
  const diagnosticsOf = (): readonly SkillDiagnostic[] => [...dropped, ...scanned.diagnostics];
  const diagnostics: Effect.Effect<readonly SkillDiagnostic[]> = Effect.sync(diagnosticsOf);
  const reload: Effect.Effect<readonly SkillDiagnostic[]> = Effect.sync(() => {
    scanned = scan(roots);
    dropped = [];
    return diagnosticsOf();
  });
  return { all, find, resolve, render, diagnostics, reload };
};

/**
 * One catalogue per runtime; per-conversation restriction comes from `ToolkitDoc.skills`.
 * The scan is synchronous, so the runtime holds the service directly: no Layer to unwrap.
 */
