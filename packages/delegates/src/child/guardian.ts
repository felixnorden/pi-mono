import { Effect, Stream } from "effect";
import type { ChildLink } from "../runtime/link.ts";
import type { ControlMessage } from "../transport/contract.ts";

/**
 * The child's link guardian: consume the control stream and keep the process
 * alive while the link is open. A closed connection ends the child, so a
 * supervisor restart cannot leave a stray child publishing to nobody.
 */
export const guard = (
  link: ChildLink["Service"],
  from: number,
  onMessage: (message: ControlMessage) => Effect.Effect<void>,
): Effect.Effect<never> =>
  link.subscribe(from).pipe(
    Stream.runForEach(onMessage),
    Effect.ignore,
    Effect.flatMap(() => Effect.never),
  );
