import { Context as EffectContext } from "effect";
import type { SessionRuntime } from "./session.ts";

/**
 * The session's resolved runtime, as the graph provides it. A leaf module so
 * `workflow.ts` can require it without loading `session.ts`, which reaches back
 * to `workflow.ts` through `extensions.ts`.
 */
export class SessionRuntimeTag extends EffectContext.Service<SessionRuntimeTag, SessionRuntime>()(
  "@ftrdotdev/pi-delegates/runtime/session-tag/SessionRuntimeTag",
) {}
