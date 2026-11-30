import { DEFAULT_INSPECT_SHORTCUT } from "./shortcut.ts";
import type { InspectorSnapshot } from "./snapshot.ts";
import { counterParts } from "./wording.ts";

/**
 * The footer status key. Pi shows every extension status on one shared footer
 * line, sorted by key, so this package owns one entry on it, not a row.
 */
export const STATUS_KEY = "delegates";

/** The panel's footer name, so the line reads the same as the strip's box label. */
const LABEL = "delegates";

/**
 * The footer line while the inspector is off. The command is the only working
 * door, so the line names it; the shortcut would be inert.
 */
export const offStatus = (): string => `${LABEL} off · /delegates`;

/**
 * The footer line while the inspector is on. Idle says so instead of printing
 * zero for every counter; live work names the counters the strip may hide.
 */
export const activeStatus = (
  counts: InspectorSnapshot["counts"],
  shortcut = DEFAULT_INSPECT_SHORTCUT,
): string => {
  const parts = counterParts(counts);
  return `${LABEL} ${parts.length === 0 ? "idle" : parts.join(" · ")} · ${shortcut}`;
};
