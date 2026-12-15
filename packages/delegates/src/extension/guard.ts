/* oxlint-disable effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-string -- imports no Effect module, so the Effect-native form is unavailable */
export type HostInstallSignals = {
  readonly tools: readonly { readonly name: string; readonly source: string }[];
  readonly commands: readonly { readonly name: string; readonly source: string }[];
};

export type CoexistenceVerdict =
  | { readonly kind: "clear" }
  | { readonly kind: "refused"; readonly conflict: string; readonly message: string };

export const COEXISTENCE_VERDICT = {
  clear: (): CoexistenceVerdict => ({ kind: "clear" }),
  refused: (conflict: string, message: string): CoexistenceVerdict => ({
    kind: "refused",
    conflict,
    message,
  }),
};

const CONFLICT = "pi-subagents";

/** `npm:pi-subagents`, `npm:pi-subagents@^0.70.1`, or a bare path segment. */
const namesPiSubagents = (source: string): boolean =>
  source.replace(/^npm:/, "").split("@")[0] === CONFLICT || source.includes(`/${CONFLICT}`);

/** One pure decision over the loaded host signals. */
export const coexistenceVerdict = (signals: HostInstallSignals): CoexistenceVerdict => {
  const visible =
    signals.tools.some((tool) => namesPiSubagents(tool.source)) ||
    signals.commands.some((command) => namesPiSubagents(command.source));

  if (!visible) return COEXISTENCE_VERDICT.clear();
  return COEXISTENCE_VERDICT.refused(
    CONFLICT,
    `@ftrdotdev/pi-delegates cannot load while ${CONFLICT} is enabled: both packages claim the same ` +
      `delegation surface. Disable it for this run, or remove it with pi remove npm:${CONFLICT}, ` +
      `then restart Pi.`,
  );
};
