import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { HostInstallSignals } from "./guard.ts";

/** Keeps the three host reads out of the guard's signature. */
export const readHostSignals = (pi: ExtensionAPI): HostInstallSignals => ({
  packages: pi.getSettings().packages ?? [],
  tools: pi.getAllTools().map((tool) => ({ name: tool.name, source: tool.sourceInfo.source })),
  commands: pi
    .getCommands()
    .map((command) => ({ name: command.name, source: command.sourceInfo.source })),
});
