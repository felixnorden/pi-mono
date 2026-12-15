// Each test is its own entry point: it builds a fresh layer for one scenario and
// runs its effects inside it, so providing there is the pattern the rule allows.
/* oxlint-disable effecttsgo/strict-effect-provide */
import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import {
  EditorTintService,
  upsertBorderTintProvider,
  EditorTintServiceLayer,
} from "./editor-tint.ts";

// ---------------------------------------------------------------------------
// EditorTintService (configure / getTint)
// ---------------------------------------------------------------------------

it.effect("returns undefined with no providers registered", () =>
  Effect.gen(function* () {
    const tint = yield* EditorTintService;
    assert.strictEqual(tint.getTint(), undefined);
  }).pipe(Effect.provide(EditorTintServiceLayer)),
);

it.effect("returns the registered provider's tint", () =>
  Effect.gen(function* () {
    const tint = yield* EditorTintService;
    tint.configure((cur) => upsertBorderTintProvider(cur, { id: "a", getTint: () => "success" }));
    assert.strictEqual(tint.getTint(), "success");
  }).pipe(Effect.provide(EditorTintServiceLayer)),
);

it.effect("the last provider with a defined tint wins (later .configure overrides)", () =>
  Effect.gen(function* () {
    const tint = yield* EditorTintService;
    tint.configure((cur) => upsertBorderTintProvider(cur, { id: "a", getTint: () => "success" }));
    tint.configure((cur) => upsertBorderTintProvider(cur, { id: "b", getTint: () => "error" }));
    assert.strictEqual(tint.getTint(), "error");
  }).pipe(Effect.provide(EditorTintServiceLayer)),
);

it.effect("providers whose tint is undefined fall through to earlier ones", () =>
  Effect.gen(function* () {
    const tint = yield* EditorTintService;
    tint.configure((cur) =>
      upsertBorderTintProvider(cur, { id: "base", getTint: () => "success" }),
    );
    tint.configure((cur) =>
      upsertBorderTintProvider(cur, { id: "pass", getTint: () => undefined }),
    );
    // "pass" is last but undefined → falls through to "base"
    assert.strictEqual(tint.getTint(), "success");
  }).pipe(Effect.provide(EditorTintServiceLayer)),
);

it.effect("upserting the same id replaces it in place", () =>
  Effect.gen(function* () {
    const tint = yield* EditorTintService;
    tint.configure((cur) => upsertBorderTintProvider(cur, { id: "x", getTint: () => "success" }));
    tint.configure((cur) => upsertBorderTintProvider(cur, { id: "x", getTint: () => "error" }));
    assert.strictEqual(tint.getTint(), "error");
  }).pipe(Effect.provide(EditorTintServiceLayer)),
);

it.effect("a provider's tint is read live on every getTint (dynamic)", () =>
  Effect.gen(function* () {
    const tint = yield* EditorTintService;
    let current: ThemeColor | undefined = "success";
    tint.configure((cur) => upsertBorderTintProvider(cur, { id: "dyn", getTint: () => current }));
    assert.strictEqual(tint.getTint(), "success");
    current = "warning";
    assert.strictEqual(tint.getTint(), "warning");
    current = undefined;
    assert.strictEqual(tint.getTint(), undefined);
  }).pipe(Effect.provide(EditorTintServiceLayer)),
);
