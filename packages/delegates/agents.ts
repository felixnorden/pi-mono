/**
 * The `@ftrdotdev/pi-delegates/agents` subpath: the declarative definition surface,
 * re-exported without the extension factory.
 */
export { defineAgent, presets } from "./src/domain/definitions.ts";
export { ApprovalRule } from "./src/domain/toolkit.ts";
export type { AgentDefinition } from "./src/domain/definitions.ts";
export type { ApprovalRule as ApprovalRuleType } from "./src/domain/toolkit.ts";
