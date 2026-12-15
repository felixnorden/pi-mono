import type { ResolvedPolicy } from "../src/transport/contract.ts";

/**
 * The policy a fixture carries when the policy itself is not the subject: no
 * root denied, and the environment inherited. A test that is about a refusal
 * builds its own pair.
 */
export const EMPTY_POLICY: ResolvedPolicy = {
  env: "inherit",
  paths: { deny: [], allow: [] },
};
