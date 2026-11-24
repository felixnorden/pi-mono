import { afterEach, assert, it, vi } from "@effect/vitest";
import { Effect } from "effect";
import { CustomEditor, type ThemeColor } from "@earendil-works/pi-coding-agent";
import {
  getKeybindings,
  setKeybindings,
  type Color,
  type EditorTheme,
} from "@earendil-works/pi-tui";
import { TuiEditor, type TuiEditorOptions } from "../ui/editor.ts";
import { fakeKeybindings, fakeTui } from "../../test-support/doubles.ts";
import { vimModeGlyph, vimModeTint } from "./mode-indicator.ts";
import {
  EditorTintService,
  type EditorTintServiceHandle,
  upsertBorderTintProvider,
} from "../ui/editor-tint.ts";
import { closeAutocomplete } from "./editor-close-autocomplete.ts";

const fakeEditorTheme: EditorTheme = {
  borderColor: (s: string) => s,
  selectList: {
    selectedPrefix: (s: string) => s,
    selectedText: (s: string) => s,
    description: (s: string) => s,
    scrollInfo: (s: string) => s,
    noMatch: (s: string) => s,
  },
};

const makeEditor = (options: TuiEditorOptions = {}): TuiEditor => {
  const tui = fakeTui();
  const kb = fakeKeybindings();
  setKeybindings(kb);
  return new TuiEditor(tui, fakeEditorTheme, kb, options);
};

/** Spy on the CustomEditor super-handler so we can observe delegation. */
const spyOnSuper = (): ReturnType<typeof vi.spyOn> =>
  vi.spyOn(CustomEditor.prototype, "handleInput").mockImplementation(() => {});

const argsOf = (spy: ReturnType<typeof vi.spyOn>): string[] =>
  spy.mock.calls.map((call: unknown[]) => call[0] as string);

/** The super-handler the runner started with; a spy must not outlive its test. */
// oxlint-disable-next-line typescript/unbound-method -- identity capture only.
const REAL_HANDLE_INPUT = CustomEditor.prototype.handleInput;

/** The keybindings global lives inside the dependency; every test puts it back. */
const ORIGINAL_KEYBINDINGS = getKeybindings();
afterEach(() => setKeybindings(ORIGINAL_KEYBINDINGS));

// ---------------------------------------------------------------------------
// Gating (vim off ⇒ plain always-insert editor)
// ---------------------------------------------------------------------------

it("passes all input through unchanged when vim is off", () => {
  const editor = makeEditor({ getVimEnabled: () => false });
  const spy = spyOnSuper();
  editor.handleInput("a");
  editor.handleInput("\x1b");
  editor.handleInput("\x1b[B");
  assert.strictEqual(spy.mock.calls.length, 3);
  assert.deepStrictEqual(argsOf(spy), ["a", "\x1b", "\x1b[B"]);
});

// ---------------------------------------------------------------------------
// Insert mode
// ---------------------------------------------------------------------------

it("inserts printable keys through super when vim is on", () => {
  const editor = makeEditor({ getVimEnabled: () => true });
  const spy = spyOnSuper();
  editor.handleInput("h");
  assert.strictEqual(spy.mock.calls.length, 1);
  assert.deepStrictEqual(argsOf(spy), ["h"]);
  assert.strictEqual((editor as unknown as { vimState: { mode: string } }).vimState.mode, "insert");
});

it("escape in insert enters normal and does not reach super", () => {
  const editor = makeEditor({ getVimEnabled: () => true });
  const spy = spyOnSuper();
  editor.handleInput("\x1b");
  assert.strictEqual(spy.mock.calls.length, 0);
  assert.strictEqual((editor as unknown as { vimState: { mode: string } }).vimState.mode, "normal");
});

it("escape in insert closes an open autocomplete popup", () => {
  const editor = makeEditor({ getVimEnabled: () => true });
  // Simulate an open popup through the guarded private surface.
  (editor as unknown as { autocompleteState: unknown }).autocompleteState = "manual";
  assert.strictEqual(editor.isShowingAutocomplete(), true);
  const spy = spyOnSuper();
  editor.handleInput("\x1b");
  assert.strictEqual(editor.isShowingAutocomplete(), false);
  assert.strictEqual(spy.mock.calls.length, 0);
});

// ---------------------------------------------------------------------------
// Normal mode
// ---------------------------------------------------------------------------

it("consumes vim motions and commands in normal mode without reaching super", () => {
  const editor = makeEditor({ getVimEnabled: () => true });
  editor.handleInput("\x1b"); // enter normal
  const spy = spyOnSuper();
  editor.handleInput("l");
  editor.handleInput("w");
  editor.handleInput("i");
  assert.strictEqual(spy.mock.calls.length, 0);
});

it("escapes and control chords in normal mode are delegated to super", () => {
  const editor = makeEditor({ getVimEnabled: () => true });
  editor.handleInput("\x1b"); // enter normal
  const spy = spyOnSuper();
  editor.handleInput("\x1b"); // escape → app.interrupt (passed through)
  editor.handleInput("\x1b[P"); // ctrl+p
  editor.handleInput("\t"); // tab
  assert.strictEqual(spy.mock.calls.length, 3);
});

it("is a plain always-insert editor when the getter is omitted", () => {
  const editor = makeEditor();
  const spy = spyOnSuper();
  editor.handleInput("a");
  assert.strictEqual(spy.mock.calls.length, 1);
  assert.strictEqual((editor as unknown as { vimState: { mode: string } }).vimState.mode, "insert");
});

// ---------------------------------------------------------------------------
// closeAutocomplete (guarded pi internals)
// ---------------------------------------------------------------------------

interface PopupLike {
  isShowingAutocomplete(): boolean;
  cancelAutocomplete?(): void;
  clearAutocompleteUi?(): void;
}

it("closes an open popup via the guarded internals", () => {
  let closed = 0;
  const editor: PopupLike = {
    isShowingAutocomplete: () => true,
    cancelAutocomplete: () => {
      closed++;
    },
  };
  closeAutocomplete(editor);
  assert.strictEqual(closed, 1);
});

it("is a no-op when no popup is showing", () => {
  let closed = 0;
  const editor: PopupLike = {
    isShowingAutocomplete: () => false,
    cancelAutocomplete: () => {
      closed++;
    },
  };
  closeAutocomplete(editor);
  assert.strictEqual(closed, 0);
});

it("degrades softly when the cancel method has been reshaped", () => {
  let cleared = 0;
  const editor: PopupLike = {
    isShowingAutocomplete: () => true,
    clearAutocompleteUi: () => {
      cleared++;
    },
  };
  closeAutocomplete(editor);
  assert.strictEqual(cleared, 1);
});

// ---------------------------------------------------------------------------
// Editor border color (generic tint source + vim registration)
// ---------------------------------------------------------------------------

/**
 * Render a tint color as a stable token. Theme colors are strings and pass
 * through; a concrete `Color` is an object, so printing it directly would
 * yield `[object Object]` — name its kind and channels instead.
 */
const tintLabel = (color: ThemeColor | Color): string => {
  if (typeof color === "string") return color;
  switch (color.kind) {
    case "indexed":
      return `indexed(${color.index})`;
    case "rgb":
      return `rgb(${color.r},${color.g},${color.b})`;
    case "oklch":
      return `oklch(${color.l},${color.c},${color.h})`;
  }
};

const makeBorderEditor = (
  tint: (() => ThemeColor | undefined) | undefined,
  extra: TuiEditorOptions = {},
): TuiEditor => {
  const tui = fakeTui();
  const kb = fakeKeybindings();
  setKeybindings(kb);
  // `borderColor` is identity in the fake theme, so a tint shows up as a
  // literal `<color>:` prefix on the border tokens we assert on.
  return new TuiEditor(tui, fakeEditorTheme, kb, {
    tintPaint: (color, s) => `${tintLabel(color)}:${s}`,
    ...(tint === undefined ? {} : { getBorderTint: tint }),
    ...extra,
  });
};

const topBorderOf = (editor: TuiEditor): string => editor.render(40)[0] ?? "";

it("keeps pi's border color when no tint source is provided", () => {
  const editor = makeBorderEditor(undefined);
  assert.ok(topBorderOf(editor).includes("╭"));
  assert.ok(!topBorderOf(editor).includes("accent:"));
});

it("keeps pi's border color when the tint source returns undefined", () => {
  const editor = makeBorderEditor(() => undefined);
  assert.ok(!topBorderOf(editor).includes("accent:"));
});

it("tints the border when a tint source returns a color", () => {
  const editor = makeBorderEditor(() => "accent");
  assert.ok(topBorderOf(editor).includes("accent:"));
});

it("tracks a changing tint source across renders", () => {
  let tint: ThemeColor | undefined;
  const editor = makeBorderEditor(() => tint);
  assert.ok(!topBorderOf(editor).includes("accent:"));
  tint = "accent";
  assert.ok(topBorderOf(editor).includes("accent:"));
  tint = undefined;
  assert.ok(!topBorderOf(editor).includes("accent:"));
});

// ---------------------------------------------------------------------------
// vim border-tint registration lives in the editor, not the state machine
// ---------------------------------------------------------------------------

const makeVimTintEditor = (
  getVimEnabled: () => boolean,
  tint: EditorTintServiceHandle,
): TuiEditor => {
  const tui = fakeTui();
  const kb = fakeKeybindings();
  setKeybindings(kb);
  const editor = new TuiEditor(tui, fakeEditorTheme, kb, {
    getVimEnabled,
    tintPaint: (color, s) => `${tintLabel(color)}:${s}`,
    getBorderTint: () => tint.getTint(),
  });
  tint.configure((current) =>
    upsertBorderTintProvider(current, { id: "vim", getTint: () => vimModeTint(editor.vimState) }),
  );
  return editor;
};

it.effect("vim registers a live provider so the border tracks normal/visual/insert", () =>
  Effect.gen(function* () {
    const editor = makeVimTintEditor(() => true, yield* EditorTintService);
    assert.ok(!topBorderOf(editor).includes("syntaxOperator:")); // insert
    editor.handleInput("\x1b"); // → normal
    assert.ok(topBorderOf(editor).includes("syntaxOperator:"));
    editor.handleInput("v"); // → visual
    assert.ok(topBorderOf(editor).includes("syntaxNumber:"));
    assert.ok(!topBorderOf(editor).includes("syntaxOperator:"));
    editor.handleInput("\x1b"); // → normal
    assert.ok(topBorderOf(editor).includes("syntaxOperator:"));
    editor.handleInput("i"); // → insert
    assert.ok(!topBorderOf(editor).includes("syntaxOperator:"));
  }).pipe(Effect.provide(EditorTintService.layer)),
);

it.effect("vim stays untinted when the toggle is off", () =>
  Effect.gen(function* () {
    const editor = makeVimTintEditor(() => false, yield* EditorTintService);
    editor.handleInput("\x1b"); // even an escape cannot leave insert gated off
    assert.ok(!topBorderOf(editor).includes("syntaxOperator:"));
  }).pipe(Effect.provide(EditorTintService.layer)),
);

it.effect("another extension can override vim's tint through configure", () =>
  Effect.gen(function* () {
    const tint = yield* EditorTintService;
    const editor = makeVimTintEditor(() => true, tint);
    editor.handleInput("\x1b"); // normal → vim tints syntaxOperator
    assert.ok(topBorderOf(editor).includes("syntaxOperator:"));
    // A later .configure from a different extension takes precedence.
    tint.configure((cur) =>
      upsertBorderTintProvider(cur, { id: "my-extension", getTint: () => "error" }),
    );
    assert.ok(topBorderOf(editor).includes("error:"));
    assert.ok(!topBorderOf(editor).includes("syntaxOperator:"));
  }).pipe(Effect.provide(EditorTintService.layer)),
);

// ---------------------------------------------------------------------------
// vim mode indicator (injectable top-border glyph)
// ---------------------------------------------------------------------------

/**
 * Mirror installEditor's wiring on a bare TuiEditor: the editor asks the
 * injected getter; installEditor supplies vim's live glyph reading the modal
 * state.
 */
const makeVimGlyphEditor = (getVimEnabled: () => boolean): TuiEditor => {
  const tui = fakeTui();
  const kb = fakeKeybindings();
  setKeybindings(kb);
  const editor = new TuiEditor(tui, fakeEditorTheme, kb, {
    getVimEnabled,
    getModeIndicator: () => vimModeGlyph(editor.vimState),
  });
  return editor;
};

it("keeps the border glyph-free when no indicator is injected", () => {
  const editor = makeEditor({ getVimEnabled: () => true });
  assert.ok(!topBorderOf(editor).includes("N"));
  assert.ok(!topBorderOf(editor).includes("I"));
  assert.ok(!topBorderOf(editor).includes("V"));
});

it("shows the insert letter by default and tracks mode transitions", () => {
  const editor = makeVimGlyphEditor(() => true);
  assert.ok(topBorderOf(editor).includes("I"));
  editor.handleInput("\x1b"); // → normal
  assert.ok(topBorderOf(editor).includes("N"));
  assert.ok(!topBorderOf(editor).includes("I"));
  editor.handleInput("v"); // → visual
  assert.ok(topBorderOf(editor).includes("V"));
  assert.ok(!topBorderOf(editor).includes("N"));
  editor.handleInput("\x1b"); // → normal
  editor.handleInput("i"); // → insert
  assert.ok(topBorderOf(editor).includes("I"));
});

it("stays glyph-free when vim is off", () => {
  const editor = makeVimGlyphEditor(() => false);
  editor.handleInput("\x1b"); // gated; cannot leave insert
  assert.ok(!topBorderOf(editor).includes("N"));
  assert.ok(!topBorderOf(editor).includes("V"));
  assert.ok(!topBorderOf(editor).includes("I"));
});

// ---------------------------------------------------------------------------
// Embedded status indicator (pi 1.0 routes working/retry/compaction here)
// ---------------------------------------------------------------------------

/** Fake pi status indicator: fixed full and spinner strings, no animation. */
const fakeStatus = (full: string, spinner: string) =>
  ({
    renderInBorder: () => full,
    renderSpinnerInBorder: () => spinner,
    dispose: () => {},
  }) as unknown as Parameters<CustomEditor["setWorkingStatusIndicator"]>[0];

it("renders an embedded status indicator in the top border", () => {
  const editor = makeEditor();
  editor.setWorkingStatusIndicator(fakeStatus("⠋ Working", "⠋"));
  assert.ok(topBorderOf(editor).includes("Working"));
});

it("keeps the status spinner when the message does not fit the border", () => {
  const editor = makeEditor();
  editor.setWorkingStatusIndicator(fakeStatus("⠋ Working on a long task", "⠋"));
  const top = editor.render(14)[0] ?? "";
  assert.ok(top.includes("⠋"));
  assert.ok(!top.includes("long task"));
});

it("returns to the plain border after the status indicator clears", () => {
  const editor = makeEditor();
  editor.setWorkingStatusIndicator(fakeStatus("⠋ Working", "⠋"));
  assert.ok(topBorderOf(editor).includes("Working"));
  editor.setWorkingStatusIndicator(undefined);
  assert.ok(!topBorderOf(editor).includes("Working"));
});

it("the super-handler spy does not outlive the test that made it", () => {
  // oxlint-disable typescript/unbound-method -- identity comparison only: the
  // policy under test is whether the runner put the original method back.
  assert.strictEqual(vi.isMockFunction(CustomEditor.prototype.handleInput), false);
  assert.strictEqual(CustomEditor.prototype.handleInput, REAL_HANDLE_INPUT);
  // oxlint-enable typescript/unbound-method
});

it("the keybindings global is restored after each test", () => {
  assert.strictEqual(getKeybindings(), ORIGINAL_KEYBINDINGS);
});
