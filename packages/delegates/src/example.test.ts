import { assert, it } from "@effect/vitest";
import { Effect } from "effect";

it.effect(
  "the gated example exports a Pi extension factory and its rule",
  () =>
    Effect.gen(function* () {
      const example = (yield* Effect.promise(() => import("../examples/gated.ts"))) as {
        readonly default?: unknown;
        readonly vaultScout?: {
          readonly approval?: { readonly gates?: readonly unknown[] };
        };
      };

      assert.strictEqual(typeof example.default, "function");
      assert.deepStrictEqual(example.vaultScout?.approval?.gates, [
        { name: "vault-access", tools: ["bash"], match: "vault" },
      ]);
    }),
  30_000,
);
