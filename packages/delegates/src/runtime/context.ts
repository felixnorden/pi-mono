import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";

/**
 * One place for the direction rule: outbound work uses the caller's signal.
 * Cleanup that must finish runs with an unbounded context, built at the call site.
 */
export const operationContext = (signal?: AbortSignal): Context =>
  signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(signal, BACKGROUND_CONTEXT);
