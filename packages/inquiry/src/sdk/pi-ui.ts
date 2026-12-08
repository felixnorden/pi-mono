/* oxlint-disable effecttsgo/node-builtin-import -- a synchronous helper or host callback, with no Effect runtime to take Path or FileSystem from */
/**
 * Bridge between the pure Effect core and pi's custom UI.
 *
 * The flow program runs on a forked fiber. `handleInput` parses raw key data
 * into core key events and feeds them through a queue; `render` builds the
 * scene from the latest machine state at the current terminal width; `done`
 * resolves the custom-UI promise when the flow completes.
 *
 * This is the thickest part of the fringe. Everything above this file in the
 * core is pi-free.
 */
/* oxlint-disable effecttsgo/process-env -- resolveFdPath reads the live PATH and agent dirs in a host callback, where no Effect runtime exists */

import {
  Array as EffectArray,
  Console,
  Effect,
  Fiber,
  Queue,
  Schema,
  String as EffectString,
} from "effect";
import { existsSync } from "fs";
import { homedir } from "os";
import { delimiter, join } from "path";
import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import {
  copyToClipboard,
  type ExtensionUIContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { QuestionResult, type Question } from "../core/domain.ts";
import { initialMachineState, type MachineState } from "../core/machine.ts";
import { buildScene } from "../core/scene.ts";
import { FileSuggestions, Keyboard, Renderer } from "../core/services.ts";
import { runQuestionnaire } from "../core/flow.ts";
import type { KeyEvent } from "../core/keyboard.ts";
import { parseKey } from "./keys.ts";
import { isNonEmptyString } from "../core/text.ts";
import { paintScene } from "./painter.ts";

/**
 * Plain text of the current question for the clipboard: the prompt, the
 * numbered options, and the implicit "Type something." entry. Empty on the
 * submit tab, where no single question is active.
 */
export const questionClipboardText = (state: MachineState): string => {
  const question = state.questions[state.currentTab];
  if (question === undefined) return "";
  const lines = [
    question.prompt,
    ...EffectArray.map(question.options, (o, i) => `${i + 1}. ${o.label}`),
  ];
  if (question.allowOther) lines.push(`${question.options.length + 1}. Type something.`);
  return EffectArray.join(lines, "\n");
};

/**
 * Program-status message (OSC 7501) shown while the questionnaire waits.
 * The message is fixed text: pi reports blocked prompts, and model output
 * must never reach the program-status stream.
 */
const blockedMessage = (questions: readonly Question[]): string =>
  questions.length > 1 ? `Answer ${questions.length} questions` : "Answer the question";

export const runQuestionUi = (
  ui: ExtensionUIContext,
  questions: readonly Question[],
  cwd: string,
): Promise<QuestionResult> =>
  ui.custom<QuestionResult>(
    (tui, theme, keybindings, done) => {
      const keys = Effect.runSync(Queue.unbounded<KeyEvent>());
      const cell: { state: MachineState } = { state: initialMachineState(questions) };

      const keyboard: Keyboard["Service"] = {
        nextKey: Queue.take(keys),
      };
      const renderer: Renderer["Service"] = {
        present: (state) =>
          Effect.sync(() => {
            cell.state = state;
            tui.requestRender();
          }),
        complete: (result) =>
          Effect.sync(() => {
            done(result);
          }),
      };

      const fiber = Effect.runFork(
        runQuestionnaire(questions).pipe(
          Effect.provideService(Keyboard, keyboard),
          Effect.provideService(Renderer, renderer),
          Effect.provideService(FileSuggestions, makeFileSuggestions(cwd)),
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              yield* Console.error("question flow failed", cause);
              done(
                QuestionResult.make({ questions: [...questions], answers: [], cancelled: true }),
              );
            }),
          ),
        ),
      );

      // Width/state-keyed render cache: the TUI calls render() on every
      // frame, but the scene only changes when the machine emits a new
      // snapshot or the terminal is resized (tui.md "Performance").
      const scene = makeSceneRenderer(() => cell.state, theme);

      const feed = (data: string): void => {
        // app.tools.expand (default ctrl+o): keep the transcript's tool-output
        // expansion toggle working while the questionnaire owns input focus.
        // The app only routes app actions through the editor, which is not
        // focused here, so intercept the key ourselves. keybindings.matches()
        // honors the user's keybindings.json (rebinds, "[]" disables).
        if (keybindings.matches(data, "app.tools.expand")) {
          ui.setToolsExpanded(!ui.getToolsExpanded());
          return;
        }
        // ctrl+y copies the current question's text. The core has no binding
        // for it, so it never reaches the keyboard queue.
        if (data === "\x19") {
          const text = questionClipboardText(cell.state);
          if (text !== "") {
            void copyToClipboard(text).then(
              () => ui.notify("Copied question"),
              (cause: unknown) =>
                ui.notify(
                  `Copy failed: ${cause instanceof Error ? cause.message : String(cause)}`,
                  "error",
                ),
            );
          }
          return;
        }
        const key = parseKey(data);
        if (key !== null) Effect.runSync(Queue.offer(keys, key));
      };

      return {
        render: (width) => scene.render(width),
        invalidate: () => {
          scene.invalidate();
          tui.requestRender();
        },
        handleInput: feed,
        // pi normalizes wheel events to logical lines (the renderer applies
        // `WheelScrollAccelerator`), so the delta is the step count directly.
        // Reuse the arrow-key path so wheel and keyboard share one cursor model.
        handleMouse: (event) => {
          if (event.type !== "wheel") return undefined;
          const delta = event.wheelDelta ?? 0;
          if (delta === 0) return { handled: false };
          const arrow = delta > 0 ? "\x1b[B" : "\x1b[A";
          for (let i = 0; i < Math.abs(delta); i++) feed(arrow);
          return { handled: true };
        },
        dispose: () => {
          Fiber.interrupt(fiber).pipe(Effect.runSync);
        },
      };
    },
    { blocked: { kind: "question", message: blockedMessage(questions) } },
  );

/**
 * Width/state-keyed scene renderer for the question box (tui.md
 * "Performance"). `buildScene` is pure and the machine emits a fresh
 * immutable snapshot on every transition, so identical (width, state) pairs
 * always paint identical lines — the cache serves those lines across TUI
 * frames while nothing changed, instead of rebuilding and repainting the
 * scene. `invalidate()` clears the cache: the TUI calls it on theme changes,
 * so the ANSI colors baked into cached lines are always rebuilt from the
 * current theme.
 */
export const makeSceneRenderer = (
  getState: () => MachineState,
  theme: Theme,
): { render(width: number): string[]; invalidate(): void } => {
  let cachedWidth: number | undefined;
  let cachedState: MachineState | undefined;
  let cachedLines: string[] | undefined;
  return {
    render(width: number): string[] {
      const state = getState();
      if (cachedLines !== undefined && cachedState === state && cachedWidth === width) {
        return cachedLines;
      }
      cachedState = state;
      cachedWidth = width;
      cachedLines = paintScene(buildScene(state, width), theme);
      return cachedLines;
    },
    invalidate(): void {
      cachedWidth = undefined;
      cachedState = undefined;
      cachedLines = undefined;
    },
  };
};

/**
 * A failed completion lookup. The popup closes on any failure, so the error
 * carries the cause for tracing only; it never reaches the user.
 */
class CompletionLookupError extends Schema.TaggedError<
  CompletionLookupError,
  { readonly brand: unique symbol }
>()("CompletionLookupError", { cause: Schema.Unknown }) {}

/**
 * File completion for the inline editor, backed by pi-tui's
 * `CombinedAutocompleteProvider` — the same machinery the main editor uses —
 * so `@` suggestions (fuzzy search, `~` expansion, quoted prefixes, directory
 * continuation) behave identically. Slash commands are not offered: the
 * editor takes a free-text answer.
 *
 * The core editor addresses characters by code point; the provider works in
 * UTF-16 code units, so both directions are converted at this seam.
 */
const makeFileSuggestions = (cwd: string): FileSuggestions["Service"] => {
  const provider = new CombinedAutocompleteProvider([], cwd, resolveFdPath());
  return {
    query: (text, cursor, force) =>
      Effect.tryPromise({
        try: () =>
          provider.getSuggestions([text], 0, codePointToUtf16(text, cursor), {
            signal: new AbortController().signal,
            force: force ?? false,
          }),
        catch: (cause) => CompletionLookupError.make({ cause }),
      }).pipe(
        Effect.map((result) =>
          result === null ? null : { prefix: result.prefix, items: result.items },
        ),
        // A failed lookup just closes the popup; it must never break the flow.
        Effect.orElseSucceed(() => null),
      ),
    apply: (text, cursor, item, prefix) =>
      Effect.sync(() => {
        const applied = provider.applyCompletion(
          [text],
          0,
          codePointToUtf16(text, cursor),
          item,
          prefix,
        );
        const line = applied.lines[0] ?? "";
        return { text: line, cursor: utf16ToCodePoint(line, applied.cursorCol) };
      }),
  };
};

/** Code-point index (core editor unit) -> UTF-16 code-unit offset. */
export const codePointToUtf16 = (text: string, cursor: number): number =>
  EffectArray.join(
    Array.from(text).slice(0, Math.max(0, Math.min(cursor, Array.from(text).length))),
    "",
  ).length;

/** UTF-16 code-unit offset -> code-point index. */
export const utf16ToCodePoint = (text: string, offset: number): number =>
  Array.from(EffectString.slice(text, 0, Math.max(0, Math.min(offset, text.length)))).length;

/**
 * Locate the `fd` binary used by the provider for fuzzy file search.
 *
 * pi ensures `fd` is available at startup (downloading it into the agent bin
 * dir when the system lacks it), so check the system PATH first, then pi's
 * managed bin dirs. Returns undefined when unavailable; the provider then
 * yields no `@` candidates, matching the main editor without fd.
 */
const resolveFdPath = (): string | undefined => {
  for (const name of ["fd", "fdfind"]) {
    for (const dir of EffectString.split(process.env.PATH ?? "", delimiter)) {
      if (dir !== "" && existsSync(join(dir, name))) return name;
    }
  }
  const agentDirs = [
    process.env.PI_CODING_AGENT_DIR,
    process.env.TAU_CODING_AGENT_DIR,
    join(homedir(), ".pi", "agent"),
    join(homedir(), ".config", "pi", "agent"),
  ];
  for (const dir of agentDirs) {
    if (!isNonEmptyString(dir)) continue;
    for (const name of ["fd", "fdfind"]) {
      const candidate = join(dir, "bin", name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
};
