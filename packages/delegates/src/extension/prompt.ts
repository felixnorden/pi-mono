/* oxlint-disable effecttsgo/prefer-effect-array -- imports no Effect module, so the Effect-native form is unavailable */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentDefinition } from "../domain/definitions.ts";

export const DELEGATES_SECTION = "delegates";
export const SECTION_BUDGET_CHARS = 400;

const HEADER = "Delegates (call delegate_launch):\n";

/**
 * Renders the preset list. The full form names each preset, its role and its
 * tools; when that exceeds the budget, names only. Never exceeds `budgetChars`.
 */
export const renderDelegatesSection = (
  definitions: readonly AgentDefinition[],
  budgetChars: number,
): string => {
  const names = definitions.map((definition) => definition.name).join(", ");
  const full = definitions
    .map((definition) => `${definition.name} — ${definition.role} — ${definition.tools.join(", ")}`)
    .join("\n");
  if (HEADER.length + full.length <= budgetChars) return HEADER + full;
  const namesOnly = HEADER + names;
  if (namesOnly.length <= budgetChars) return namesOnly;
  const fitted: string[] = [];
  for (const name of definitions.map((definition) => definition.name)) {
    const candidate = HEADER + [...fitted, name].join(", ");
    if (candidate.length > budgetChars) break;
    fitted.push(name);
  }
  return HEADER + fitted.join(", ");
};

export interface PromptDeps {
  readonly catalogue: { readonly presets: readonly AgentDefinition[] };
  /** Absent: never refused. Present and true: the package is inactive. */
  readonly revoked?: () => boolean;
}

export const registerPromptSection = (pi: ExtensionAPI, deps: PromptDeps): void => {
  pi.on("before_agent_start", async (event) => {
    if (deps.revoked?.() ?? false) return undefined;
    const active = event.systemPromptOptions.selectedTools ?? [];
    if (!active.includes("delegate_launch")) return undefined;
    event.systemPromptOptions.sections[DELEGATES_SECTION] = renderDelegatesSection(
      deps.catalogue.presets,
      SECTION_BUDGET_CHARS,
    );
    return undefined;
  });
};
