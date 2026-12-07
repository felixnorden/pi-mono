/* oxlint-disable effecttsgo/prefer-effect-array -- imports no Effect module, so the Effect-native form is unavailable */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { HostInstallSignals } from "./guard.ts";

/** Keeps the loaded host reads out of the guard's signature. */
export const readHostSignals = (pi: ExtensionAPI): HostInstallSignals => ({
  tools: pi.getAllTools().map((tool) => ({ name: tool.name, source: tool.sourceInfo.source })),
  commands: pi
    .getCommands()
    // Skills and prompt templates also appear here; only an extension command
    // can claim the same delegation surface as @ftrdotdev/pi-delegates.
    .filter((command) => command.source === "extension")
    .map((command) => ({ name: command.name, source: command.sourceInfo.source })),
});
