import type { EnvTarget } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";

/**
 * Builds the file and shell environment of one delegate conversation.
 *
 * pi-durable leaves `api.env` undefined when `Harness.open` gets no `env`
 * option, and then every read, write and bash tool inside a delegate fails with
 * "No execution environment is configured". The conversation's own `cwd` wins;
 * the session cwd is the fallback shown to every local environment.
 */
export const conversationEnv =
  (fallbackCwd: string) =>
  (target: Pick<EnvTarget, "cwd">): NodeExecutionEnv =>
    new NodeExecutionEnv({ cwd: target.cwd ?? fallbackCwd });
