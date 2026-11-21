export type HostInstallSignals = {
  readonly packages: readonly (string | { readonly source: string })[];
  readonly tools: readonly { readonly name: string; readonly source: string }[];
  readonly commands: readonly { readonly name: string; readonly source: string }[];
};

export type CoexistenceVerdict =
  | { readonly kind: "clear" }
  | { readonly kind: "refused"; readonly conflict: string; readonly message: string };

const CONFLICT = "pi-subagents";

/** `npm:pi-subagents`, `npm:pi-subagents@^0.70.1`, or a bare path segment. */
const namesPiSubagents = (source: string): boolean =>
  source.replace(/^npm:/, "").split("@")[0] === CONFLICT || source.includes(`/${CONFLICT}`);

const sourceOf = (entry: string | { readonly source: string }): string =>
  typeof entry === "string" ? entry : entry.source;

/** One pure decision over the host install signals. */
export const coexistenceVerdict = (signals: HostInstallSignals): CoexistenceVerdict => {
  const visible =
    signals.packages.some((entry) => namesPiSubagents(sourceOf(entry))) ||
    signals.tools.some((tool) => namesPiSubagents(tool.source)) ||
    signals.commands.some((command) => namesPiSubagents(command.source));

  if (!visible) return { kind: "clear" };
  return {
    kind: "refused",
    conflict: CONFLICT,
    message:
      `pi-delegates cannot load while ${CONFLICT} is installed: both packages claim the same ` +
      `delegation surface. Remove it with pi remove npm:${CONFLICT}, then restart Pi.`,
  };
};
