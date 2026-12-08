/* oxlint-disable effecttsgo/async-function, effecttsgo/prefer-effect-array -- imports no Effect module, so the Effect-native form is unavailable */
/**
 * Question Tool - the single entry point for interactive questions.
 *
 * Asks the user one or more questions with options, plus an optional
 * "Type something" free-text path. A single question renders a simple option
 * list; multiple questions render a tabbed interface with a submit tab.
 *
 * The core logic lives in `src/core/` (pure Effect) and `src/sdk/` (pi
 * adapter). This file only wires the tool definition to pi.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
  QuestionListParamsJsonSchema,
  decodeParams,
  normalizeQuestions,
  prepareQuestionArgs,
  type Answer,
} from "../core/domain.ts";
import { runQuestionUi } from "../sdk/pi-ui.ts";

/**
 * System prompt contribution. The snippet appears in the "Available tools"
 * section; the guidelines are appended to the Guidelines section when this
 * tool is active. Every bullet names the tool so the model associates the
 * guidance with it.
 */
const questionToolSystemPromptContribution = {
  snippet:
    "Ask the user to decide with interactive questions, selectable options, or a typed answer",
  guidelines: [
    "Use the question tool when the user must decide, choose between options, or confirm. Use the tool instead of ending your reply with a question in plain text.",
    "Ask all open questions in one call. Put one question per entry in questions[]. A single question shows an option list. Multiple questions show a tabbed interface with a submit tab.",
    "Write 2-5 options per question. Each option has a label. An option can also have a one-line description. The user can type a free-text answer at 'Type something.'. Set allowOther: false only when one of the listed options is required.",
    "Set multiple: true when the user can pick more than one answer. The options render as checkboxes. A multi-select question has many options. You do not need many yes/no questions. The user can still add custom alternatives when allowOther is true.",
    "Treat a cancelled question result as a declined answer. Do not re-ask unless the answer is needed for the next step. When you re-ask, change the form.",
  ],
} as const;

const cancelledDetails = { questions: [], answers: [], cancelled: true };

type RenderableQuestion = {
  prompt?: unknown;
  label?: unknown;
  id?: unknown;
  options?: Array<{ label?: unknown }>;
};

const questionLabel = (q: RenderableQuestion): string => {
  if (typeof q.label === "string") return q.label;
  if (typeof q.id === "string") return q.id;
  return "";
};

export default function question(pi: ExtensionAPI) {
  pi.registerTool({
    name: "question",
    label: "Question",
    description:
      "Ask the user one or more multiple-choice questions. The tool returns the user's answers. Use the tool when you need input from the user. Clarify requirements, choose an approach, or confirm a decision. Prefer this over asking in plain text. A single question shows an option list. Multiple questions show a tabbed interface with a submit tab. The user can also type a custom answer. Set multiple: true to ask for one or more answers as checkboxes.",
    // Single source of truth: generated from the Effect schema in the core.
    parameters: QuestionListParamsJsonSchema,
    promptSnippet: questionToolSystemPromptContribution.snippet,
    promptGuidelines: [...questionToolSystemPromptContribution.guidelines],
    executionMode: "sequential",

    prepareArguments(args: unknown): unknown {
      // Shim legacy calls from older sessions (old `question` tool shape).
      // The schema tolerates unknown keys, so extra fields pass through.
      return prepareQuestionArgs(args);
    },

    async execute(_toolCallId, params: unknown, _signal, _onUpdate, ctx) {
      if (ctx.mode !== "tui") {
        return {
          content: [
            { type: "text", text: "Error: UI not available (running in non-interactive mode)" },
          ],
          details: { ...cancelledDetails },
        };
      }

      let decoded;
      try {
        decoded = decodeParams(params);
      } catch (error) {
        return {
          content: [
            { type: "text", text: `Error: invalid parameters: ${(error as Error).message}` },
          ],
          details: { ...cancelledDetails },
        };
      }

      const questions = normalizeQuestions(decoded);
      if (questions.length === 0) {
        return {
          content: [{ type: "text", text: "Error: No questions provided" }],
          details: { ...cancelledDetails },
        };
      }

      const result = await runQuestionUi(ctx.ui, questions, ctx.cwd);

      if (result.cancelled) {
        return {
          content: [{ type: "text", text: "User cancelled the questionnaire" }],
          details: result,
        };
      }

      // Group answers by question so a multi-select question reads as one
      // block ("Q1: selected 1. A, wrote: X") rather than several rows.
      const byId = new Map<string, Answer[]>();
      for (const a of result.answers) {
        const list = byId.get(a.id) ?? [];
        list.push(a);
        byId.set(a.id, list);
      }
      const answerLines = [...byId.entries()].map(([id, ans]) => {
        const qLabel = questions.find((q) => q.id === id)?.label ?? id;
        const parts = ans.map((a) =>
          a.wasCustom ? `user wrote: ${a.label}` : `user selected: ${a.index}. ${a.label}`,
        );
        return `${qLabel}: ${parts.join(", ")}`;
      });

      return {
        content: [{ type: "text", text: answerLines.join("\n") }],
        details: result,
      };
    },

    renderCall(args: unknown, theme, _context) {
      const qs = (args as { questions?: RenderableQuestion[] }).questions ?? [];
      if (qs.length === 1) {
        const q = qs[0];
        let text =
          theme.style("question ", { fg: "toolTitle", bold: true }) +
          theme.fg("muted", typeof q?.prompt === "string" ? q.prompt : "");
        const opts = Array.isArray(q?.options) ? q.options : [];
        if (opts.length > 0) {
          const labels = opts.map((o) => (typeof o.label === "string" ? o.label : ""));
          const numbered = [...labels, "Type something."].map((o, i) => `${i + 1}. ${o}`);
          text += `\n${theme.fg("dim", `  Options: ${numbered.join(", ")}`)}`;
        }
        return new Text(text, 0, 0);
      }
      const labels = qs.map(questionLabel).join(", ");
      let text =
        theme.style("question ", { fg: "toolTitle", bold: true }) +
        theme.fg("muted", `${qs.length} questions`);
      if (labels !== "") {
        text += theme.fg("dim", ` (${labels})`);
      }
      return new Text(text, 0, 0);
    },

    renderResult(result, _options, theme, _context) {
      const details = result.details as
        | {
            questions?: unknown[];
            answers?: Array<{ id: string; label: string; wasCustom: boolean; index?: number }>;
            cancelled?: boolean;
          }
        | undefined;
      if (details === undefined || !Array.isArray(details.answers)) {
        const text = result.content[0];
        return new Text(text?.type === "text" ? text.text : "", 0, 0);
      }
      if (details.cancelled ?? false) {
        return new Text(theme.fg("warning", "Cancelled"), 0, 0);
      }
      // Group by question so a multi-select answer renders as one line.
      const grouped = new Map<string, Array<(typeof details.answers)[number]>>();
      for (const a of details.answers ?? []) {
        const list = grouped.get(a.id) ?? [];
        list.push(a);
        grouped.set(a.id, list);
      }
      const lines = [...grouped.entries()].map(([id, ans]) => {
        const parts = ans.map((a) =>
          a.wasCustom
            ? `${theme.fg("muted", "(wrote) ")}${a.label}`
            : `${a.index !== undefined ? `${a.index}. ` : ""}${a.label}`,
        );
        return `${theme.fg("success", "✓ ")}${theme.fg("accent", id)}: ${parts.join(", ")}`;
      });
      return new Text(lines.join("\n"), 0, 0);
    },
  });
}
