import { Effect } from "effect";
import type { SessionHandle } from "../src/runtime/handle.ts";
import type { SessionRuntime } from "../src/runtime/session.ts";

/**
 * A handle over an already-open runtime, for a fixture that only reads through
 * the accessor. It never runs in the session graph: the graph runner is the one
 * field a real open supplies.
 */
export const handleFor = (runtime: SessionRuntime): SessionHandle => ({
  runtime,
  run: () => Effect.die(new Error("this fixture never runs in the session graph")),
  // The fixture closes through the session it opened; this handle is only an accessor.
  close: async () => {},
});
