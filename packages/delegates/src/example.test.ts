import assert from "node:assert/strict";
import { it } from "vitest";

it("the gated example exports a Pi extension factory and its rule", async () => {
  const example = (await import("../examples/gated.ts")) as {
    readonly default?: unknown;
    readonly vaultScout?: {
      readonly approval?: { readonly gates?: readonly unknown[] };
    };
  };

  assert.strictEqual(typeof example.default, "function");
  assert.deepStrictEqual(example.vaultScout?.approval?.gates, [
    { name: "vault-access", tools: ["bash"], match: "vault" },
  ]);
}, 30_000);
