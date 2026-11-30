import { DEFAULT_INSPECT_SHORTCUT } from "./shortcut.ts";
import type { InspectorSnapshot } from "./snapshot.ts";

/** The footer status key. Pi keeps one footer slot per key; this package owns one. */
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
 * zero for every counter; live work names the counters a collapsed strip hides.
 */
export const activeStatus = (
  counts: InspectorSnapshot["counts"],
  shortcut = DEFAULT_INSPECT_SHORTCUT,
): string => {
  const parts: string[] = [];
  if (counts.running > 0) parts.push(`running ${counts.running}`);
  if (counts.queued > 0) parts.push(`queued ${counts.queued}`);
  if (counts.waiting > 0) parts.push(`waiting ${counts.waiting}`);
  if (counts.gates > 0) parts.push(`gates ${counts.gates}`);
  if (counts.requests > 0) parts.push(`requests ${counts.requests}`);
  if (parts.length === 0) parts.push("idle");
  return `${LABEL} ${parts.join(" · ")} · ${shortcut}`;
};
