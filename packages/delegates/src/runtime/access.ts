import { Context as EffectContext, Effect, Ref } from "effect";
import type { HandleAccessor, SessionGraph } from "./handle.ts";

/**
 * The live session handle, as a value a module can hold.
 *
 * A tool's `execute` is built before any graph exists, so it keeps this service
 * instead of the handle: `current()` reads the handle at call time and `run`
 * hands one effect to the graph's runner, which is the only crossing a
 * promise-shaped member may make.
 *
 * Both members read the ref when they are called, never when the service is
 * built, so a registry installed early still sees the session the graph fills
 * in later.
 */
export class SessionAccess extends EffectContext.Service<
  SessionAccess,
  {
    readonly current: () => HandleAccessor | undefined;
    /** The graph's runner; dies when no session is open, as `run` callers expect. */
    readonly run: <A, E>(effect: Effect.Effect<A, E, SessionGraph>) => Effect.Effect<A, E>;
  }
>()("@ftrdotdev/pi-delegates/runtime/access/SessionAccess") {
  static make(current?: Ref.Ref<HandleAccessor | undefined>): SessionAccess["Service"] {
    const handle = (): HandleAccessor | undefined =>
      current === undefined ? undefined : Ref.getUnsafe(current);

    // `Effect.suspend` defers the read to run time, so the effect a caller builds
    // early still runs against the session that exists when it is handed over.
    const run = <A, E>(effect: Effect.Effect<A, E, SessionGraph>): Effect.Effect<A, E> =>
      Effect.suspend(() => {
        const runner = handle()?.run;
        if (runner === undefined) {
          return Effect.die(
            new Error("The delegation runtime is not ready; start a session first."),
          );
        }
        return runner(effect);
      });

    return SessionAccess.of({ current: handle, run });
  }
}
