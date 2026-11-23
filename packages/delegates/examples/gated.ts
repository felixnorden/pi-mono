/**
 * A one-file definition for a scratch checkout.
 *
 * Load it as the only extension:
 *
 *   pi -ne -e <checkout>/packages/delegates/examples/gated.ts
 *
 * Do not also load `packages/delegates`, or the tools register twice.
 */
import { createDelegatesExtension } from "../index.ts";
import { defineAgent } from "../agents.ts";

export const vaultScout = defineAgent({
  name: "vault-scout",
  role: "Gated vault scout",
  prompt: {
    role:
      "You run the shell command you are asked for and report its output. " +
      "You cannot change files.",
  },
  tools: ["read", "bash"],
  extensions: ["coding-tools"],
  approval: {
    gates: [{ name: "vault-access", tools: ["bash"], match: "vault" }],
  },
});

export default createDelegatesExtension({ definitions: [vaultScout] });
