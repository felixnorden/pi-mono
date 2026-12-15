/**
 * Pure interaction state machine for the question flow.
 *
 * Encodes the UX contract of the legacy `question` and `questionnaire` tools:
 * - Single question: simple option list, answering completes immediately.
 * - Multiple questions: tab bar navigation, optional submit tab, answering
 *   advances to the next tab.
 * - Returning to an answered tab highlights the current answer; reopening
 *   "Type something" pre-fills the editor so the answer can be edited.
 * - "Type something" opens an inline editor; Enter submits the typed answer,
 *   Esc returns to the options.
 *
 * `step` is a pure reducer: same state + event -> same next state. The flow
 * program (and its tests) drive it with keyboard events.
 */

import { Array as Arr, Match, Number as Num, String as Str, Option } from "effect";
import type { KeyEvent } from "./keyboard.ts";
import {
  editorBackspace,
  editorDelete,
  editorFromText,
  editorInsert,
  editorMoveEnd,
  editorMoveHome,
  editorMoveLeft,
  editorMoveRight,
  emptyEditor,
  sanitizePaste,
  type EditorState,
} from "./editor.ts";
import { Answer, QuestionResult, type Question } from "./domain.ts";
import type { SuggestionItem } from "./services.ts";

/** An option as presented to the user. The last one is the "Type something" entry when `allowOther` is set. */
export interface OptionChoice {
  readonly label: string;
  readonly description?: string;
  readonly recommended: boolean;
  readonly isOther: boolean;
}

/**
 * One row in a multi-select question's option list. The selection itself
 * lives in the question's answer array; these entries only describe what each
 * row is so the machine and the scene stay in sync.
 */
export type MultiEntry =
  | {
      readonly kind: "option";
      readonly index: number;
      readonly label: string;
      readonly description?: string;
      readonly recommended: boolean;
    }
  | { readonly kind: "custom"; readonly label: string }
  | { readonly kind: "add" };

const MULTI_ENTRY = {
  option: (
    index: number,
    label: string,
    recommended: boolean,
    description?: string,
  ): MultiEntry => ({
    kind: "option",
    index,
    label,
    ...(description === undefined ? {} : { description }),
    recommended,
  }),
  custom: (label: string): MultiEntry => ({ kind: "custom", label }),
  add: (): MultiEntry => ({ kind: "add" }),
};

/**
 * The rows shown on the active multi-select question's tab: the checkbox
 * options, then any custom answers already added (as removable chips), and
 * the "Add your own answer" entry when `allowOther` is set.
 */
export const multiEntries = (state: MachineState): readonly MultiEntry[] => {
  const question = state.questions[state.currentTab];
  if (question === undefined || question.multiple !== true) return [];
  const answers = state.answers.get(question.id) ?? [];
  const entries: MultiEntry[] = Arr.map(question.options, (o, i) =>
    MULTI_ENTRY.option(i, o.label, o.recommended, o.description),
  );
  for (const a of answers) {
    if (a.wasCustom) entries.push(MULTI_ENTRY.custom(a.label));
  }
  if (question.allowOther) entries.push(MULTI_ENTRY.add());
  return entries;
};

/** Whether a multi-select checkbox row is currently selected. */
export const isMultiEntrySelected = (state: MachineState, entry: MultiEntry): boolean => {
  const question = state.questions[state.currentTab];
  if (question === undefined) return false;
  const answers = state.answers.get(question.id) ?? [];
  if (entry.kind === "option") return isOptionSelected(answers, entry.index);
  return false;
};

/** The open file-completion popup over the inline editor. */
export interface SuggestionState {
  /** The `@` token prefix the items replace. */
  readonly prefix: string;
  readonly items: readonly SuggestionItem[];
  /** Index of the highlighted item (wraps at both ends). */
  readonly selectedIndex: number;
}

export type Mode = "single" | "multi";

export interface MachineState {
  readonly mode: Mode;
  readonly questions: readonly Question[];
  /** Active tab: 0..questions.length-1 for questions, `questions.length` for the submit tab. */
  readonly currentTab: number;
  readonly optionIndex: number;
  /** Whether the inline "Type something" editor is open. */
  readonly inputMode: boolean;
  /** Answers grouped by question id; a multi-select question holds several. */
  readonly answers: ReadonlyMap<string, readonly Answer[]>;
  readonly editor: EditorState;
  /** Open file-completion popup, or null when closed. */
  readonly suggestions: SuggestionState | null;
}

export type MachineAction =
  | { readonly type: "none" }
  | { readonly type: "applySuggestion" }
  | { readonly type: "forceSuggestion" }
  | { readonly type: "complete"; readonly result: QuestionResult };

export interface StepResult {
  readonly state: MachineState;
  readonly action: MachineAction;
}

export const initialMachineState = (questions: readonly Question[]): MachineState => ({
  mode: questions.length > 1 ? "multi" : "single",
  questions,
  currentTab: 0,
  optionIndex: 0,
  inputMode: false,
  answers: new Map(),
  editor: emptyEditor(),
  suggestions: null,
});

/** Options of the active question, with the "Type something" entry appended when allowed. */
export const currentOptions = (state: MachineState): readonly OptionChoice[] =>
  optionsForTab(state.questions, state.currentTab);

/** Options of the question on the given tab, with the "Type something" entry appended when allowed. */
export const optionsForTab = (
  questions: readonly Question[],
  tab: number,
): readonly OptionChoice[] => {
  const question = questions[tab];
  if (question === undefined) return [];
  const options: OptionChoice[] = Arr.map(question.options, (o) => ({
    label: o.label,
    ...(o.description === undefined ? {} : { description: o.description }),
    recommended: o.recommended,
    isOther: false,
  }));
  if (question.allowOther) {
    options.push({ label: "Type something.", isOther: true, recommended: false });
  }
  return options;
};

export const isAllAnswered = (state: MachineState): boolean =>
  Arr.every(state.questions, (q) => state.answers.has(q.id));

export const step = (state: MachineState, event: KeyEvent): StepResult =>
  state.inputMode ? stepInEditor(state, event) : stepInOptions(state, event);

/** No-op: the event is intentionally ignored in this mode. */
const ignore = (state: MachineState): StepResult => ({ state, action: { type: "none" } });

/**
 * Text before the cursor, used to detect `@` completion contexts.
 *
 * The pattern mirrors pi-tui's default trigger pattern: `@` at the start of
 * the text or right after whitespace, followed by non-whitespace.
 */
export const textBeforeCursor = (editor: EditorState): string => {
  const chars = Array.from(editor.text);
  return Arr.join(chars.slice(0, editor.cursor), "");
};

/** Whether the text before the cursor should open the `@` file popup. */
export const isAtCompletionContext = (before: string): boolean => /(?:^|\s)@[^\s]*$/.test(before);

/** Open the popup with the given items, preselecting the best match. */
export const openSuggestions = (
  state: MachineState,
  prefix: string,
  items: readonly SuggestionItem[],
): MachineState => ({
  ...state,
  suggestions: {
    prefix,
    items,
    selectedIndex: bestSuggestionIndex(items, prefix),
  },
});

/** Apply a new editor state. */
const edit = (state: MachineState, editor: EditorState): StepResult => ({
  state: { ...state, editor },
  action: { type: "none" },
});

/**
 * Preselect the item that best matches the typed prefix, like pi-tui:
 * exact `value` match wins, else the first item whose `value` starts with the
 * prefix, else the first item.
 */
const bestSuggestionIndex = (items: readonly SuggestionItem[], prefix: string): number => {
  const exact = Option.getOrElse(
    Arr.findFirstIndex(items, (item) => item.value === prefix),
    () => -1,
  );
  if (exact !== -1) return exact;
  const starting = Option.getOrElse(
    Arr.findFirstIndex(items, (item) => Str.startsWith(item.value, prefix)),
    () => -1,
  );
  return starting === -1 ? 0 : starting;
};

const stepInOptions = (state: MachineState, event: KeyEvent): StepResult => {
  const question = state.questions[state.currentTab];
  const onQuestion = state.currentTab < state.questions.length;
  return Match.valueTags(event, {
    // Tab navigation (multi-question mode only)
    tab: () => (state.mode === "multi" ? moveTab(state, 1) : ignore(state)),
    right: () => (state.mode === "multi" ? moveTab(state, 1) : ignore(state)),
    shiftTab: () => (state.mode === "multi" ? moveTab(state, -1) : ignore(state)),
    left: () => (state.mode === "multi" ? moveTab(state, -1) : ignore(state)),
    // Selection moves are inert on the submit tab
    up: () => (onQuestion ? moveSelection(state, -1) : ignore(state)),
    down: () => (onQuestion ? moveSelection(state, 1) : ignore(state)),
    // Enter confirms the choice: a single-select question records and advances;
    // a multi-select question confirms the selection and moves on. The strict
    // comparison, rather than `?? false`, is what narrows `question` for the
    // handler arguments here and below.
    enter: () =>
      !onQuestion
        ? maybeSubmit(state)
        : question?.multiple === true
          ? confirmMultiple(state, question)
          : chooseOption(state),
    escape: () => complete(state, true),
    // Space (a `char(" ")` event) toggles selections on a multi-select
    // question and selects on a single-select question; other characters are
    // ignored while navigating options.
    char: (event) =>
      onQuestion && event.char === " "
        ? question?.multiple === true
          ? toggleMultiEntry(state, question)
          : chooseOption(state)
        : ignore(state),
    paste: () => ignore(state),
    shiftEnter: () => ignore(state),
    backspace: () => ignore(state),
    delete: () => ignore(state),
    home: () => ignore(state),
    end: () => ignore(state),
  });
};

const moveTab = (state: MachineState, dir: -1 | 1): StepResult => {
  const totalTabs = state.questions.length + 1;
  const currentTab = (state.currentTab + dir + totalTabs) % totalTabs;
  return { state: enterTab({ ...state, currentTab }), action: { type: "none" } };
};

/**
 * Prepare a tab for display: highlight the option that reflects an existing
 * answer (the chosen option, or "Type something" for a custom answer) and
 * close any open editor.
 */
const enterTab = (state: MachineState): MachineState => ({
  ...state,
  inputMode: false,
  editor: emptyEditor(),
  suggestions: null,
  optionIndex: answeredOptionIndex(state) ?? 0,
});

/** Option index that reflects the existing answer on the current tab, if any. */
const answeredOptionIndex = (state: MachineState): number | undefined => {
  const question = state.questions[state.currentTab];
  if (question === undefined) return undefined;
  if (question.multiple) return undefined; // no single "current answer" to highlight
  const answer = state.answers.get(question.id)?.[0];
  if (answer === undefined) return undefined;
  const options = optionsForTab(state.questions, state.currentTab);
  if (answer.wasCustom) return options.length - 1; // the "Type something" entry
  if (answer.index === undefined) return undefined;
  return Num.clamp(answer.index - 1, { minimum: 0, maximum: options.length - 1 });
};

/** Number of rows the user can navigate on the active tab. */
const navigableCount = (state: MachineState): number => {
  const question = state.questions[state.currentTab];
  return (question?.multiple ?? false) ? multiEntries(state).length : currentOptions(state).length;
};

const moveSelection = (state: MachineState, dir: -1 | 1): StepResult => {
  const count = navigableCount(state);
  const optionIndex = Num.clamp(state.optionIndex + dir, { minimum: 0, maximum: count - 1 });
  return { state: { ...state, optionIndex }, action: { type: "none" } };
};

/** Enter on the submit tab: submit only when every question is answered. */
const maybeSubmit = (state: MachineState): StepResult =>
  isAllAnswered(state) ? complete(state, false) : ignore(state);

/** Enter on a question tab: pick the highlighted option, or open the editor. */
const chooseOption = (state: MachineState): StepResult => {
  const question = state.questions[state.currentTab];
  if (question === undefined) return ignore(state);
  const option = currentOptions(state)[state.optionIndex];
  if (option === undefined) return ignore(state);
  if (option.isOther) {
    const existing = state.answers.get(question.id)?.[0];
    return {
      state: {
        ...state,
        inputMode: true,
        editor: existing?.wasCustom === true ? editorFromText(existing.label) : emptyEditor(),
        suggestions: null,
      },
      action: { type: "none" },
    };
  }
  return advanceAfterAnswer(
    withAnswer(state, question, option.label, false, state.optionIndex + 1),
  );
};

/** Space on a multi-select row: toggle an option, remove a chip, or open the editor. */
const toggleMultiEntry = (state: MachineState, question: Question): StepResult => {
  const entry = multiEntries(state)[state.optionIndex];
  if (entry === undefined) return ignore(state);
  return Match.value(entry).pipe(
    Match.discriminators("kind")({
      option: (choice): StepResult => ({
        state: toggleOption(state, question, choice.index, choice.label),
        action: { type: "none" },
      }),
      custom: (choice): StepResult => ({
        state: removeCustom(state, question, choice.label),
        action: { type: "none" },
      }),
      add: (): StepResult => ({
        state: { ...state, inputMode: true, editor: emptyEditor(), suggestions: null },
        action: { type: "none" },
      }),
    }),
    Match.exhaustive,
  );
};

/** Enter on a multi-select question: open the add-editor or confirm and move on. */
const confirmMultiple = (state: MachineState, question: Question): StepResult => {
  const entry = multiEntries(state)[state.optionIndex];
  // Mirror single-select: Enter on "Add your own answer" opens the type mode.
  if (entry?.kind === "add") {
    return {
      state: { ...state, inputMode: true, editor: emptyEditor(), suggestions: null },
      action: { type: "none" },
    };
  }
  return answersFor(state, question).length === 0 ? ignore(state) : advanceAfterAnswer(state);
};

const stepInEditor = (state: MachineState, event: KeyEvent): StepResult => {
  const suggestions = state.suggestions;
  return suggestions === null
    ? stepInEditorPlain(state, event)
    : stepInEditorWithSuggestions(state, event, suggestions);
};

/**
 * Key handling while the completion popup is open. Navigation and selection
 * keys drive the popup; text and cursor keys fall through to normal editor
 * handling (the flow re-queries afterwards).
 */
const stepInEditorWithSuggestions = (
  state: MachineState,
  event: KeyEvent,
  suggestions: SuggestionState,
): StepResult =>
  Match.valueTags(event, {
    up: () => moveSuggestionSelection(state, -1, suggestions),
    down: () => moveSuggestionSelection(state, 1, suggestions),
    tab: () => ({ state, action: { type: "applySuggestion" } as const }),
    enter: () => ({ state, action: { type: "applySuggestion" } as const }),
    escape: () => closeSuggestions(state),
    // Everything else is regular editor input; the flow refreshes the popup.
    char: (e) => edit(state, editorInsert(state.editor, e.char)),
    paste: (e) => edit(state, editorInsert(state.editor, sanitizePaste(e.text))),
    shiftEnter: () => edit(state, editorInsert(state.editor, "\n")),
    backspace: () => edit(state, editorBackspace(state.editor)),
    delete: () => edit(state, editorDelete(state.editor)),
    left: () => edit(state, editorMoveLeft(state.editor)),
    right: () => edit(state, editorMoveRight(state.editor)),
    home: () => edit(state, editorMoveHome(state.editor)),
    end: () => edit(state, editorMoveEnd(state.editor)),
    shiftTab: () => ignore(state),
  });

/** Regular editor keys: navigation keys are inert while typing. */
const stepInEditorPlain = (state: MachineState, event: KeyEvent): StepResult =>
  Match.valueTags(event, {
    escape: () => exitEditor(state),
    enter: () => submitEditor(state),
    char: (e) => edit(state, editorInsert(state.editor, e.char)),
    paste: (e) => edit(state, editorInsert(state.editor, sanitizePaste(e.text))),
    shiftEnter: () => edit(state, editorInsert(state.editor, "\n")),
    backspace: () => edit(state, editorBackspace(state.editor)),
    delete: () => edit(state, editorDelete(state.editor)),
    left: () => edit(state, editorMoveLeft(state.editor)),
    right: () => edit(state, editorMoveRight(state.editor)),
    home: () => edit(state, editorMoveHome(state.editor)),
    end: () => edit(state, editorMoveEnd(state.editor)),
    // Navigation keys are inert while typing
    up: () => ignore(state),
    down: () => ignore(state),
    tab: () => ({ state, action: { type: "forceSuggestion" } as const }),
    shiftTab: () => ignore(state),
  });

/** Move the popup highlight, wrapping at both ends. */
const moveSuggestionSelection = (
  state: MachineState,
  dir: -1 | 1,
  suggestions: SuggestionState,
): StepResult => {
  const count = suggestions.items.length;
  if (count === 0) return ignore(state);
  const selectedIndex = (((suggestions.selectedIndex + dir) % count) + count) % count;
  return {
    state: { ...state, suggestions: { ...suggestions, selectedIndex } },
    action: { type: "none" },
  };
};

/** Close the completion popup, keeping the editor open. */
const closeSuggestions = (state: MachineState): StepResult => ({
  state: { ...state, suggestions: null },
  action: { type: "none" },
});

/** Esc in the editor: leave without answering. */
const exitEditor = (state: MachineState): StepResult => ({
  state: { ...state, inputMode: false, editor: emptyEditor(), suggestions: null },
  action: { type: "none" },
});

/** Enter in the editor: submit the typed answer. */
const submitEditor = (state: MachineState): StepResult => {
  const question = state.questions[state.currentTab];
  if (question === undefined) return ignore(state);
  const label = Str.trim(state.editor.text) || "(no response)";
  const closed = { inputMode: false, editor: emptyEditor(), suggestions: null } as const;
  if (question.multiple) {
    // Multi-select: each typed answer becomes one added alternative and the
    // user stays on the tab to add more or confirm with Done.
    return { state: { ...addCustom(state, question, label), ...closed }, action: { type: "none" } };
  }
  const next = withAnswer(state, question, label, true);
  return advanceAfterAnswer({ ...next, ...closed });
};

const answersFor = (state: MachineState, question: Question): readonly Answer[] =>
  state.answers.get(question.id) ?? [];

const isOptionSelected = (answers: readonly Answer[], index: number): boolean =>
  Arr.some(answers, (a) => !a.wasCustom && a.index === index + 1);

/** Toggle a checkbox option on/off in the question's answer array. */
const toggleOption = (
  state: MachineState,
  question: Question,
  optionIndex: number,
  label: string,
): MachineState => {
  const current = answersFor(state, question);
  const answers = new Map(state.answers);
  if (isOptionSelected(current, optionIndex)) {
    const next = Arr.filter(
      current,
      (a) => !(a.wasCustom === false && a.index === optionIndex + 1),
    );
    if (next.length === 0) answers.delete(question.id);
    else answers.set(question.id, next);
  } else {
    const answer = Answer.make({
      id: question.id,
      label,
      wasCustom: false,
      index: optionIndex + 1,
    });
    answers.set(question.id, [...current, answer]);
  }
  return { ...state, answers };
};

/** Remove a custom answer chip by label. */
const removeCustom = (state: MachineState, question: Question, label: string): MachineState => {
  const answers = new Map(state.answers);
  const next = Arr.filter(answersFor(state, question), (a) => !(a.wasCustom && a.label === label));
  if (next.length === 0) answers.delete(question.id);
  else answers.set(question.id, next);
  return { ...state, answers };
};

/** Append a newly typed custom alternative to the question's answers. */
const addCustom = (state: MachineState, question: Question, label: string): MachineState => {
  const answers = new Map(state.answers);
  const answer = Answer.make({ id: question.id, label, wasCustom: true });
  answers.set(question.id, [...answersFor(state, question), answer]);
  return { ...state, answers };
};

const withAnswer = (
  state: MachineState,
  question: Question,
  label: string,
  wasCustom: boolean,
  index?: number,
): MachineState => {
  const answers = new Map(state.answers);
  answers.set(
    question.id,
    index === undefined
      ? [Answer.make({ id: question.id, label, wasCustom })]
      : [Answer.make({ id: question.id, label, wasCustom, index })],
  );
  return { ...state, answers };
};

const advanceAfterAnswer = (state: MachineState): StepResult => {
  if (state.mode === "single") return complete(state, false);
  const currentTab =
    state.currentTab < state.questions.length - 1 ? state.currentTab + 1 : state.questions.length;
  return { state: enterTab({ ...state, currentTab }), action: { type: "none" } };
};

const complete = (state: MachineState, cancelled: boolean): StepResult => ({
  state,
  action: {
    type: "complete",
    result: QuestionResult.make({
      questions: [...state.questions],
      answers: Arr.flatMap([...state.answers.values()], (group) => group),
      cancelled,
    }),
  },
});
