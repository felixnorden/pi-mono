import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
  withoutAbortSignal,
} from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";

/**
 * One place for the direction rule: outbound work uses the caller's signal,
 * cleanup runs with an unbounded context.
 */
export const operationContext = (signal?: AbortSignal): Context =>
  signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(signal, BACKGROUND_CONTEXT);

export const cleanupContext = (context: Context): Context => withoutAbortSignal(context);
