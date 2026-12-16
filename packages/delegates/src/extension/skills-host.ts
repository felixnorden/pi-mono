import { loadSkills } from "@earendil-works/pi-coding-agent";
import { Array as Arr } from "effect";
import type { SkillDiagnostic, SkillScan } from "../domain/skills.ts";

/** Where Pi finds skills for one session. */
export interface SkillRoots {
  readonly cwd: string;
  readonly agentDir: string;
  readonly skillPaths: readonly string[];
}

/**
 * The host-side bridge to Pi's skill catalogue. Only the extension runs inside
 * Pi's loader and can import the host package; the result is metadata handed to
 * the supervisor and, per run, to the child through the bootstrap frame.
 */
export const scanSkills = (roots: SkillRoots): SkillScan => {
  const result = loadSkills({
    cwd: roots.cwd,
    agentDir: roots.agentDir,
    skillPaths: [...roots.skillPaths],
    includeDefaults: true,
  });
  return {
    skills: Arr.map(result.skills, (skill) => ({
      name: skill.name,
      description: skill.description,
      filePath: skill.filePath,
      baseDir: skill.baseDir,
      disableModelInvocation: skill.disableModelInvocation,
    })),
    diagnostics: Arr.map(result.diagnostics, (entry): SkillDiagnostic => ({
      code: `skill.${entry.type}`,
      detail: `${entry.path ?? "skills"}: ${entry.message}`,
    })),
  };
};
