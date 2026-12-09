import type { SessionHandle } from "../src/runtime/handle.ts";
import type { SessionRuntime } from "../src/runtime/session.ts";

/**
 * A handle over an already-open runtime, for a fixture that only reads through
 * the accessor. It carries no graph runner: a test session's own handle is the
 * one that runs effects in the graph, so this fixture never pretends to.
 */
export const handleFor = (runtime: SessionRuntime): Omit<SessionHandle, "run"> => ({
  runtime,
  // The fixture closes through the session it opened; this handle is only an accessor.
  close: () => Promise.resolve(),
});
