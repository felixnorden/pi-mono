import { assert, it } from "@effect/vitest";
import { Context, Effect, Layer, PlatformError, Scope, String as Str } from "effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { MergePlatformLayer } from "./layer-kit.ts";

/** One service per construction, so a test can read which build it got. */
class Built extends Context.Service<Built, { readonly rows: string[] }>()(
  "@ftrdotdev/pi-delegates/test-support/layer-kit.test/Built",
) {}

const counter = { builds: 0 };

const CountingLayer: Layer.Layer<Built> = Layer.effect(
  Built,
  Effect.sync(() => {
    counter.builds += 1;
    return Built.of({ rows: [] });
  }),
);

/** One scenario the SuiteLayer runs more than once against the same build. */
const scenario = (
  label: string,
): Effect.Effect<
  void,
  PlatformError.PlatformError,
  Built | FileSystem.FileSystem | Path.Path | Scope.Scope
> =>
  Effect.gen(function* () {
    const store = yield* Built;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "delegates-kit-" });
    assert.strictEqual(Str.endsWith(path.join(directory, "a.txt"), "a.txt"), true);
    store.rows.push(label);
  });

const HoistedLayer = it.layer(MergePlatformLayer(CountingLayer));

HoistedLayer(
  "the kit builds one layer per SuiteLayer when the layer factory is HoistedLayer",
  (it) => {
    it.effect("two scenarios share one construction and one store", () =>
      Effect.gen(function* () {
        // Relative counts, so a shuffled SuiteLayer order cannot change the result.
        const built = counter.builds;
        yield* scenario("first");
        yield* scenario("second");
        assert.strictEqual(counter.builds, built, "one build serves the whole SuiteLayer");
        assert.deepStrictEqual((yield* Built).rows, ["first", "second"]);
      }),
    );
  },
);

const PerTestLayer = it.layer(MergePlatformLayer(CountingLayer), { buildPerTest: true });

PerTestLayer(
  "a file that needs a fresh store gets one layer per test when buildPerTest is set",
  (it) => {
    it.effect("the build is a new instance with an empty store", () =>
      Effect.gen(function* () {
        // Relative counts, so a shuffled SuiteLayer order cannot change the result.
        const built = counter.builds;
        assert.deepStrictEqual((yield* Built).rows, [], "the store did not carry a row over");
        yield* scenario("third");
        yield* scenario("fourth");
        assert.strictEqual(counter.builds, built, "one build serves every scenario in this test");
        assert.deepStrictEqual((yield* Built).rows, ["third", "fourth"]);
      }),
    );
  },
);
