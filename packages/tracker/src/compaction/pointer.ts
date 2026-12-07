import { formatItemId } from "../core/deps.ts";
import type { Subject } from "./candidate.ts";

/** The custom-message type the resume turn carries. */
export const SMART_COMPACTION_CUSTOM_TYPE = "tracker/smart-compaction";

/**
 * A continuation note naming the next chunk's head after compaction. It reads
 * as a continuation of the current work, never as a new request, and it is
 * never written to a plan file.
 */
export const resumePointer = (subject: Subject): string => {
  const head = subject.candidates[0];
  if (head === undefined) return `Continue list ${subject.chunk.name}.`;
  return (
    `Continue list ${subject.chunk.name}. ` +
    `Next: ${formatItemId(head.id)} (group ‹${subject.chunk.ordinal}›, ` +
    `${subject.chunk.remaining} ${subject.chunk.remaining === 1 ? "item" : "items"} left): ${head.text}.`
  );
};
