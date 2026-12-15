/* oxlint-disable effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-number, effecttsgo/prefer-effect-string -- imports no Effect module, so the Effect-native form is unavailable */
/**
 * Scene model: the pure, terminal-agnostic rendering output of the core.
 *
 * A scene is a list of lines; a line is a list of spans. Each span carries
 * plain text plus an optional style token from our own palette. The fringe
 * painter maps style tokens to the pi theme and emits ANSI. The core never
 * touches ANSI codes or terminal themes.
 */

import { buildBoxFrame } from "@ftrdotdev/pi-tui/box-frame";
import type { MachineState } from "./machine.ts";
import {
  currentOptions,
  isAllAnswered,
  isMultiEntrySelected,
  multiEntries,
  type SuggestionState,
} from "./machine.ts";
import { isNonEmptyString, truncateToWidth, visibleWidth } from "./text.ts";
import type { EditorState } from "./editor.ts";

export type Style =
  | "accent"
  | "border"
  | "muted"
  | "dim"
  | "text"
  | "success"
  | "warning"
  | "cursor"
  | "toolTitle";

export interface Span {
  readonly text: string;
  readonly style?: Style;
  readonly bold?: boolean;
}

export type SceneLine = readonly Span[];

export interface Scene {
  readonly lines: readonly SceneLine[];
}

export const span = (text: string, style?: Style, bold: boolean = false): Span => ({
  text,
  ...(style === undefined ? {} : { style }),
  ...(bold ? { bold: true } : {}),
});

export const line = (...spans: readonly Span[]): SceneLine => spans;

/** Concatenated plain text of a line (used by tests and simple consumers). */
export const plain = (sceneLine: SceneLine): string => sceneLine.map((s) => s.text).join("");

/**
 * Word-wrap a styled line to a maximum visible width, preserving spans across
 * line breaks. Continuation lines keep the styles of the tokens they contain.
 * Literal newlines inside spans split lines.
 */
export const wrapLine = (content: SceneLine, width: number): readonly SceneLine[] => {
  if (width <= 0) return [content];

  // Split at literal newlines first
  const segments: Span[][] = [[]];
  for (const s of content) {
    const parts = s.text.split(/(\r\n|\r|\n)/);
    for (const part of parts) {
      if (part === "\r\n" || part === "\r" || part === "\n") {
        segments.push([]);
        continue;
      }
      if (part !== "")
        segments.at(-1)?.push({
          text: part,
          ...(s.style === undefined ? {} : { style: s.style }),
          ...(s.bold === undefined ? {} : { bold: s.bold }),
        });
    }
  }

  const out: SceneLine[] = [];
  for (const segment of segments) {
    out.push(...wrapSegment(segment, width));
  }
  return out;
};

const wrapSegment = (segment: SceneLine, width: number): readonly SceneLine[] => {
  if (segment.length === 0) return [[]];
  const joined = plain(segment);
  if (visibleWidth(joined) <= width) return [segment];

  // Split spans into whitespace/non-whitespace tokens, preserving style
  const tokens: Span[] = [];
  for (const s of segment) {
    for (const part of s.text.split(/(\s+)/)) {
      if (part !== "")
        tokens.push({
          text: part,
          ...(s.style === undefined ? {} : { style: s.style }),
          ...(s.bold === undefined ? {} : { bold: s.bold }),
        });
    }
  }

  const lines: Span[][] = [];
  let current: Span[] = [];
  let currentWidth = 0;
  for (const token of tokens) {
    const tokenWidth = visibleWidth(token.text);
    const isWhitespace = token.text.trim() === "";
    if (tokenWidth > width && !isWhitespace) {
      if (current.length > 0) {
        lines.push(trimEndLine(current));
        current = [];
        currentWidth = 0;
      }
      const broken = breakLongSpan(token, width);
      const last = broken.at(-1);
      if (last === undefined) continue;
      lines.push(...broken.slice(0, -1));
      current = last;
      currentWidth = visibleWidth(plain(current));
      continue;
    }
    if (currentWidth + tokenWidth > width && current.length > 0) {
      lines.push(trimEndLine(current));
      current = isWhitespace ? [] : [token];
      currentWidth = isWhitespace ? 0 : tokenWidth;
    } else {
      if (current.length === 0 && isWhitespace) continue;
      current.push(token);
      currentWidth += tokenWidth;
    }
  }
  if (current.length > 0) lines.push(trimEndLine(current));
  return lines.length > 0 ? lines : [[]];
};

const trimEndLine = (spans: Span[]): Span[] => {
  const out = spans.slice();
  while (out.at(-1)?.text.trim() === "") out.pop();
  const last = out.at(-1);
  if (last === undefined) return [];
  out[out.length - 1] = { ...last, text: last.text.trimEnd() };
  return out;
};

const breakLongSpan = (token: Span, width: number): readonly Span[][] => {
  const chunks: string[] = [];
  let current = "";
  let currentWidth = 0;
  for (const ch of token.text) {
    const w = visibleWidth(ch);
    if (currentWidth + w > width && current !== "") {
      chunks.push(current);
      current = "";
      currentWidth = 0;
    }
    current += ch;
    currentWidth += w;
  }
  if (current !== "") chunks.push(current);
  if (chunks.length === 0) chunks.push("");
  return chunks.map((text) => [
    {
      text,
      ...(token.style === undefined ? {} : { style: token.style }),
      ...(token.bold === undefined ? {} : { bold: token.bold }),
    },
  ]);
};

/** Description and subtitle indent for the option block: seven cells, two more than before the marker column. */
const OPTION_TEXT_INDENT = "       ";

/**
 * The option block's left gutter: the cursor cell, then the reserved marker
 * column. Every row reserves the column, so the block has one geometry
 * regardless of question data. The `✓` is the tab bar's success glyph. The
 * cell after `✓` stays blank, so labels start at the same column with or
 * without a recommendation.
 */
const optionRowPrefix = (selected: boolean, recommended: boolean): SceneLine => [
  selected ? span("→ ", "accent") : span("  "),
  recommended ? span("✓ ", "success") : span("  "),
];

/**
 * Build the scene for the current machine state.
 *
 * The whole questionnaire is framed in the house rounded border (╭─╮│╰─╯) —
 * the same geometry `buildEditorBox` and the BorderedBox component use —
 * replacing the legacy flat accent separators. Inside: wrapped prompt,
 * numbered options with `→ ` selection marker (the same arrow the main
 * editor's autocomplete popup uses), optional tab bar, inline editor box,
 * and a help line.
 */
export const buildScene = (state: MachineState, width: number): Scene => {
  const renderWidth = Math.max(1, width);
  const frame = buildBoxFrame(renderWidth, { paddingX: 0 });
  if (frame === null) return { lines: [] };
  const contentWidth = frame.contentWidth;
  const lines: SceneLine[] = [];
  const question = state.questions[state.currentTab];
  const options = currentOptions(state);

  const pushWrapped = (prefix: SceneLine, content: SceneLine): void => {
    const prefixWidth = visibleWidth(plain(prefix));
    if (prefixWidth >= contentWidth) {
      lines.push([...prefix, ...content]);
      return;
    }
    const wrapped = wrapLine(content, contentWidth - prefixWidth);
    for (const [index, line] of wrapped.entries()) {
      lines.push(index === 0 ? [...prefix, ...line] : [span(" ".repeat(prefixWidth)), ...line]);
    }
  };

  const renderOptions = (): void => {
    if (question?.multiple ?? false) {
      renderMultiOptions();
      return;
    }
    for (const [i, option] of options.entries()) {
      const selected = i === state.optionIndex;
      const isOther = option.isOther;
      const labelText = `${i + 1}. ${option.label}${isOther && state.inputMode ? " ✎" : ""}`;
      const color = selected || (isOther && state.inputMode) ? "accent" : "text";
      pushWrapped(optionRowPrefix(selected, option.recommended), [span(labelText, color)]);
      if (isNonEmptyString(option.description)) {
        pushWrapped([span(OPTION_TEXT_INDENT)], [span(option.description, "muted")]);
      } else if (option.isOther && !state.inputMode && question !== undefined) {
        // Show an existing custom answer as a subtitle under "Type something".
        // The strict comparison, rather than `?? false`, is what narrows
        // `answer` for the label read below.
        const answer = state.answers.get(question.id)?.[0];
        if (answer?.wasCustom === true) {
          pushWrapped(
            [span(OPTION_TEXT_INDENT)],
            [span(`Current answer: ${answer.label}`, "muted")],
          );
        }
      }
    }
  };

  /**
   * Multi-select question rows: checkbox options, removable custom-answer
   * chips, and the "Add your own answer" entry.
   */
  const renderMultiOptions = (): void => {
    const entries = multiEntries(state);
    for (const [i, entry] of entries.entries()) {
      const selected = i === state.optionIndex;
      const checked = isMultiEntrySelected(state, entry);
      let labelText: string;
      let description: string | undefined;
      if (entry.kind === "option") {
        // Reuse the tab bar's outline (`□`) / filled (`■`) boxes so a checked
        // checkbox reads like a filled tab square.
        labelText = `${checked ? "■" : "□"} ${entry.index + 1}. ${entry.label}`;
        description = entry.description;
      } else if (entry.kind === "custom") {
        labelText = `■ ${entry.label}`;
      } else {
        labelText = "+ Add your own answer";
      }
      pushWrapped(optionRowPrefix(selected, entry.kind === "option" && entry.recommended), [
        span(labelText, selected ? "accent" : "text"),
      ]);
      if (isNonEmptyString(description)) {
        pushWrapped([span(OPTION_TEXT_INDENT)], [span(description, "muted")]);
      }
    }
  };

  // Tab bar (multi-question mode only)
  if (state.mode === "multi") {
    const tabs: Span[] = [span("← ")];
    for (const [i, q] of state.questions.entries()) {
      const active = i === state.currentTab;
      const answered = state.answers.has(q.id);
      // Active tab gets a bordered square (`▣`); finished tabs are solid
      // (`■`), unfinished ones are outline squares (`□`). No background
      // fill — like the editor popup, the current item is marked by symbol
      // and accent color rather than a greyed block.
      const box = active ? "▣" : answered ? "■" : "□";
      const color = active ? "accent" : answered ? "success" : "muted";
      tabs.push(span(` ${box} ${q.label} `, color), span(" "));
    }
    const canSubmit = isAllAnswered(state);
    const isSubmitTab = state.currentTab === state.questions.length;
    const submitText = " ✓ Submit ";
    tabs.push(
      isSubmitTab ? span(submitText, "accent") : span(submitText, canSubmit ? "success" : "dim"),
      span(" →"),
    );
    pushWrapped([span(" ")], tabs);
    lines.push([]);
  }

  // Content
  if (state.inputMode && question !== undefined) {
    pushWrapped([span(" ")], [span(question.prompt, "text")]);
    lines.push([]);
    renderOptions();
    lines.push([]);
    pushWrapped([span(" ")], [span("Your answer:", "muted")]);
    // The editor box spans the content between the rails minus its 1-space
    // gutter; the popup floats two spaces deeper under the input.
    for (const editorLine of buildEditorBox(state.editor, Math.max(1, contentWidth - 1))) {
      lines.push([span(" "), ...editorLine]);
    }
    if (state.suggestions !== null) {
      for (const popupLine of buildSuggestionPopup(
        state.suggestions,
        Math.max(1, contentWidth - 4),
      )) {
        lines.push([span("  "), ...popupLine]);
      }
    }
    lines.push([]);
    if (state.suggestions !== null) {
      pushWrapped([span(" ")], [span("↑↓ pick • Enter/Tab complete • Esc close", "dim")]);
    } else {
      pushWrapped(
        [span(" ")],
        [span("Enter to submit • Shift+Enter for newline • Esc to go back", "dim")],
      );
    }
  } else if (state.currentTab === state.questions.length) {
    pushWrapped([span(" ")], [span("Ready to submit", "accent", true)]);
    lines.push([]);
    for (const q of state.questions) {
      const answers = state.answers.get(q.id);
      if (answers !== undefined && answers.length > 0) {
        // A single answer keeps the legacy bare label; a multi-select answer
        // lists each chosen option/alternative with its index.
        const first = answers[0];
        const rendered =
          answers.length === 1 && first !== undefined
            ? first.wasCustom
              ? `(wrote) ${first.label}`
              : first.label
            : answers
                .map((a) => (a.wasCustom ? `(wrote) ${a.label}` : `${a.index}. ${a.label}`))
                .join(", ");
        pushWrapped([span(" ")], [span(`${q.label}: `, "muted"), span(rendered, "text")]);
      }
    }
    lines.push([]);
    if (isAllAnswered(state)) {
      pushWrapped([span(" ")], [span("Press Enter to submit", "success")]);
    } else {
      const missing = state.questions
        .filter((q) => !state.answers.has(q.id))
        .map((q) => q.label)
        .join(", ");
      pushWrapped([span(" ")], [span(`Unanswered: ${missing}`, "warning")]);
    }
  } else if (question !== undefined) {
    pushWrapped([span(" ")], [span(question.prompt, "text")]);
    lines.push([]);
    renderOptions();
  }

  lines.push([]);
  if (!state.inputMode) {
    const isMultiSelect = question?.multiple ?? false;
    const help =
      state.mode === "multi"
        ? isMultiSelect
          ? "Tab/←→ navigate • ↑↓ move • Space toggles • Enter confirm • Esc cancel"
          : "Tab/←→ navigate • ↑↓ select • Enter confirm • Esc cancel"
        : isMultiSelect
          ? "↑↓ move • Space toggles • Enter confirm • Esc cancel"
          : "↑↓ navigate • Enter to select • Esc to cancel";
    pushWrapped([span(" ")], [span(help, "dim")]);
  }

  // Frame the interior: accent border with rails, body padded to the content
  // width so the rails stay flush (the same layout the BorderedBox component
  // produces around ANSI children). Body rows are pre-wrapped, so a row that
  // still exceeds the content width indicates a measurement mismatch; clamp it
  // rather than letting it push the rail past the terminal (pi hard-crashes on
  // any custom-UI line wider than the terminal).
  const border = (text: string): Span => span(text, "accent");
  const framed: SceneLine[] = [
    [border(frame.top.left), border(frame.top.fill), border(frame.top.right)],
  ];
  for (const content of lines) {
    const pad = contentWidth - visibleWidth(plain(content));
    const body =
      pad > 0
        ? [...content, span(" ".repeat(pad))]
        : pad < 0
          ? clampLine(content, contentWidth)
          : content;
    framed.push([border(frame.railLeft), ...body, border(frame.railRight)]);
  }
  framed.push([border(frame.bottom.left), border(frame.bottom.fill), border(frame.bottom.right)]);
  return { lines: framed };
};

/**
 * Clip a scene line to at most `width` visible columns, dropping whole spans
 * and truncating the last kept span (the same clipping BorderedBox applies to
 * body rows via truncateToWidth). Defensive only: scene content is
 * pre-wrapped, so this should never truncate once widths are accurate.
 */
export const clampLine = (content: SceneLine, width: number): SceneLine => {
  const out: Span[] = [];
  let used = 0;
  for (const s of content) {
    const w = visibleWidth(s.text);
    const room = width - used;
    if (room <= 0) break;
    if (w <= room) {
      out.push(s);
      used += w;
    } else {
      const kept = truncateToWidth(s.text, room);
      if (kept !== "" || out.length === 0) out.push({ ...s, text: kept });
      break;
    }
  }
  return out;
};

/**
 * Build the inline editor box lines (without the leading gutter space).
 */
export const buildEditorBox = (editor: EditorState, boxWidth: number): readonly SceneLine[] => {
  const box = Math.max(4, boxWidth);
  const frame = buildBoxFrame(box, { paddingX: 1 });
  if (frame === null) return [];
  const border = (text: string): Span => span(text, "border");
  const rows = buildEditorRows(editor, frame.contentWidth);
  return [
    [border(frame.top.left), border(frame.top.fill), border(frame.top.right)],
    ...rows.map((row) => [
      border(frame.railLeft),
      span(frame.padLeft),
      ...row,
      span(frame.padRight),
      border(frame.railRight),
    ]),
    [border(frame.bottom.left), border(frame.bottom.fill), border(frame.bottom.right)],
  ];
};

/**
 * The editor's content rows, wrapped and padded to `contentWidth` (no frame).
 * The cursor is a reverse-video cell that replaces the character under it, or
 * a trailing space at the end of the text.
 */
export const buildEditorRows = (
  editor: EditorState,
  contentWidth: number,
): readonly SceneLine[] => {
  const chars = Array.from(editor.text);
  const cursor = Math.min(editor.cursor, chars.length);

  // Split into logical lines at newlines, wrap each to the content width, and
  // flatten into rendered rows. Each row records the UTF-16 offset of its start
  // within the original text so the cursor can be placed precisely.
  const rows: LayoutChunk[] = [];
  let offset = 0;
  for (const lineText of editor.text.split("\n")) {
    for (const chunk of layoutChunks(lineText, contentWidth)) {
      rows.push({ text: chunk.text, start: offset + chunk.start });
    }
    offset += lineText.length + 1; // +1 for the newline
  }

  const cursorUtf16 = chars.slice(0, cursor).join("").length;
  let cursorRow = rows.length - 1;
  for (const [i, row] of rows.entries()) {
    if (cursorUtf16 >= row.start && cursorUtf16 <= row.start + row.text.length) {
      cursorRow = i;
      break;
    }
  }

  const out: SceneLine[] = [];
  for (const [i, row] of rows.entries()) {
    const rowChars = Array.from(row.text);
    let cursorAtEnd = false;
    let cursorCol = 0;
    if (i === cursorRow) {
      if (cursorUtf16 >= row.start + row.text.length) {
        cursorAtEnd = true;
        cursorCol = rowChars.length;
      } else {
        cursorCol = Array.from(row.text.slice(0, cursorUtf16 - row.start)).length;
      }
    }
    const spans: Span[] = [];
    for (const [j, char] of rowChars.entries()) {
      if (i === cursorRow && j === cursorCol && !cursorAtEnd) {
        spans.push(span(char, "cursor"));
      } else {
        spans.push(span(char));
      }
    }
    if (i === cursorRow && cursorAtEnd) {
      // Reserve a trailing cell for the cursor only when the row has room:
      // at exact fill the cursor cell would overflow the frame rails, so it
      // is dropped (the cursor rests on the last cell — the same clipping
      // BorderedBox applies to body rows via truncateToWidth).
      const roomForCursor = visibleWidth(plain(spans)) + 1 <= contentWidth;
      if (roomForCursor) spans.push(span(" ", "cursor"));
    }
    // Pad content to the content width so the rails stay flush (the cursor
    // cell counts toward the width).
    const renderedWidth = visibleWidth(plain(spans));
    const padding = " ".repeat(Math.max(0, contentWidth - renderedWidth));
    if (padding !== "") spans.push(span(padding));
    out.push(spans);
  }
  return out;
};

interface LayoutChunk {
  readonly text: string;
  /** UTF-16 offset of the chunk start within the original text. */
  readonly start: number;
}

/**
 * Build the file-completion popup lines (without the leading gutter).
 *
 * Mirrors pi-tui's SelectList used by the main editor: the highlighted item
 * is marked with `→ ` and rendered in accent foreground (the main editor's
 * `theme.selectList.selectedText` — no background fill), descriptions align
 * in a primary column when width allows, and a `(n/m)` indicator appears
 * when the list overflows the visible window of five items.
 */
export const buildSuggestionPopup = (
  suggestions: SuggestionState,
  width: number,
): readonly SceneLine[] => {
  const renderWidth = Math.max(10, width);
  const { items, selectedIndex } = suggestions;
  const maxVisible = 5;
  const start = Math.max(
    0,
    Math.min(selectedIndex - Math.floor(maxVisible / 2), Math.max(0, items.length - maxVisible)),
  );
  const end = Math.min(start + maxVisible, items.length);

  const lines: SceneLine[] = [];
  for (const [offset, item] of items.slice(start, end).entries()) {
    const i = start + offset;
    const isSelected = i === selectedIndex;
    const marker = isSelected ? "→ " : "  ";
    const label = item.label;
    const description = item.description?.replace(/\r\n|\r|\n/g, " ");
    if (isNonEmptyString(description) && renderWidth > 40) {
      const primary = Math.max(1, Math.min(32, renderWidth - 6));
      const maxPrimary = Math.max(1, primary - 2);
      const truncatedLabel = truncateToWidth(label, maxPrimary);
      const spacing = " ".repeat(Math.max(1, primary - visibleWidth(truncatedLabel)));
      const remaining = renderWidth - 2 - visibleWidth(truncatedLabel) - spacing.length - 2;
      if (remaining > 10) {
        const truncatedDescription = truncateToWidth(description, remaining);
        lines.push(
          isSelected
            ? [span(marker + truncatedLabel + spacing + truncatedDescription, "accent")]
            : [
                span(marker),
                span(truncatedLabel),
                span(spacing),
                span(truncatedDescription, "muted"),
              ],
        );
        continue;
      }
    }
    const maxPrimary = renderWidth - 2;
    const truncatedLabel = truncateToWidth(label, maxPrimary);
    lines.push(
      isSelected ? [span(marker + truncatedLabel, "accent")] : [span(marker), span(truncatedLabel)],
    );
  }
  if (start > 0 || end < items.length) {
    lines.push([span(`  (${selectedIndex + 1}/${items.length})`, "muted")]);
  }
  return lines;
};

const layoutChunks = (text: string, width: number): readonly LayoutChunk[] => {
  if (text === "") return [{ text: "", start: 0 }];
  if (visibleWidth(text) <= width) return [{ text, start: 0 }];

  // Whitespace-run tokens with UTF-16 offsets
  const tokens: { text: string; start: number }[] = [];
  const re = /\s+/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) tokens.push({ text: text.slice(last, match.index), start: last });
    tokens.push({ text: match[0], start: match.index });
    last = match.index + match[0].length;
  }
  if (last < text.length) tokens.push({ text: text.slice(last), start: last });

  const chunks: LayoutChunk[] = [];
  let current = "";
  let currentStart = 0;
  let currentWidth = 0;
  let hasContent = false;
  for (const token of tokens) {
    const tokenWidth = visibleWidth(token.text);
    const isWhitespace = token.text.trim() === "";
    if (tokenWidth > width && !isWhitespace) {
      if (hasContent) {
        chunks.push({ text: current, start: currentStart });
        current = "";
        currentWidth = 0;
        hasContent = false;
      }
      const pieces = breakLongString(token.text, width);
      const tail = pieces.at(-1);
      if (tail === undefined) continue;
      for (const piece of pieces.slice(0, -1)) {
        chunks.push({ text: piece, start: token.start });
      }
      current = tail;
      currentStart = token.start + (token.text.length - current.length);
      currentWidth = visibleWidth(current);
      hasContent = true;
      continue;
    }
    if (currentWidth + tokenWidth > width && hasContent) {
      chunks.push({ text: current, start: currentStart });
      current = isWhitespace ? "" : token.text;
      currentStart = isWhitespace ? token.start + token.text.length : token.start;
      currentWidth = isWhitespace ? 0 : tokenWidth;
      hasContent = !isWhitespace;
    } else {
      if (!hasContent && isWhitespace) continue;
      if (!hasContent) {
        currentStart = token.start;
        hasContent = true;
      }
      current += token.text;
      currentWidth += tokenWidth;
    }
  }
  if (hasContent) chunks.push({ text: current, start: currentStart });
  if (chunks.length === 0) chunks.push({ text: "", start: 0 });
  return chunks;
};

const breakLongString = (text: string, width: number): readonly string[] => {
  const lines: string[] = [];
  let current = "";
  let currentWidth = 0;
  for (const ch of text) {
    const w = visibleWidth(ch);
    if (currentWidth + w > width && current !== "") {
      lines.push(current);
      current = "";
      currentWidth = 0;
    }
    current += ch;
    currentWidth += w;
  }
  if (current !== "") lines.push(current);
  return lines.length > 0 ? lines : [""];
};
