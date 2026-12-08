import type {
  AgentSettledEvent,
  AgentStartEvent,
  MessageEndEvent,
  MessageStartEvent,
  MessageUpdateEvent,
  ToolExecutionStartEvent,
  TurnEndEvent,
  TurnStartEvent,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { Array as EffectArray, Context, Layer } from "effect";
import type { IconMode, TelemetryConfig } from "./config.ts";
import type { IconGlyphs } from "./icons.ts";
import { resolveGlyphs } from "./icons.ts";
import { fmtTokens, formatCost, formatDuration } from "./utils.ts";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { DECLARATIONS, narrowCap } from "./chrome/declarations.ts";
import { composeLine, fitSurface, type Decision } from "./chrome/budget.ts";
import type { FactId } from "./chrome/facts.ts";

const STALL_THRESHOLD_MS = 1000;

type TelemetryEvent =
  | AgentStartEvent
  | AgentSettledEvent
  | TurnStartEvent
  | MessageStartEvent
  | MessageUpdateEvent
  | MessageEndEvent
  | ToolExecutionStartEvent
  | TurnEndEvent;
type AgentMessage = MessageStartEvent["message"];
type AssistantMessage = Extract<AgentMessage, { role: "assistant" }>;

interface MessageTiming {
  lastUpdateMs: number;
  firstOutputMs: number | null;
  inStall: boolean;
}

interface TurnTiming {
  startMs: number;
  firstTokenMs: number | null;
  currentMessage: MessageTiming | null;
  messages: AssistantMessage[];
  generationMs: number;
  stallMs: number;
  stallCount: number;
}

export interface TurnTelemetry {
  tps: number | null;
  ttftMs: number;
  totalMs: number;
  inputTokens: number;
  outputTokens: number;
  stallMs: number;
  stallCount: number;
  rateUsdPerMTokens: number | null;
  generationMs: number;
  totalTokens: number;
  costUsd: number;
  measurementMs: number | null;
}

function isAssistantMessage(message: AgentMessage): message is AssistantMessage {
  return message.role === "assistant";
}

function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export class TurnTelemetryTracker {
  private readonly now: () => number;
  private turn: TurnTiming | undefined;
  private agentStartMs: number | null = null;
  private agentTurns: TurnTelemetry[] = [];

  constructor(now: () => number = () => performance.now()) {
    this.now = now;
  }

  handle(event: TelemetryEvent): TurnTelemetry | undefined {
    switch (event.type) {
      case "agent_start":
        if (this.agentStartMs === null) {
          this.agentStartMs = this.now();
          this.agentTurns = [];
        }
        return;
      case "agent_settled":
        return this.endAgent();
      case "turn_start":
        this.startTurn();
        return;
      case "message_start":
        this.startMessage(event.message);
        return;
      case "message_update":
        this.updateMessage(event);
        return;
      case "message_end":
        this.endMessage(event.message);
        return;
      case "tool_execution_start":
        return;
      case "turn_end":
        return this.endTurnAndCollect();
    }
  }

  private startTurn(): void {
    this.turn = {
      startMs: this.now(),
      firstTokenMs: null,
      currentMessage: null,
      messages: [],
      generationMs: 0,
      stallMs: 0,
      stallCount: 0,
    };
  }

  private startMessage(message: AgentMessage): void {
    if (this.turn === undefined || !isAssistantMessage(message)) return;
    const now = this.now();
    this.turn.currentMessage = {
      lastUpdateMs: now,
      firstOutputMs: null,
      inStall: false,
    };
  }

  private updateMessage(event: MessageUpdateEvent): void {
    const turn = this.turn;
    const current = turn?.currentMessage;
    const streamEvent = event.assistantMessageEvent;
    if (
      streamEvent.type !== "text_delta" &&
      streamEvent.type !== "thinking_delta" &&
      streamEvent.type !== "toolcall_delta"
    )
      return;
    if (streamEvent.delta.length === 0) return;
    const message = event.message;
    if (
      turn === undefined ||
      current === undefined ||
      current === null ||
      !isAssistantMessage(message)
    )
      return;

    const now = this.now();
    if (current.firstOutputMs === null) {
      current.firstOutputMs = now;
      turn.firstTokenMs ??= now;
      current.lastUpdateMs = now;
      return;
    }

    const gap = now - current.lastUpdateMs;
    if (gap >= STALL_THRESHOLD_MS) {
      if (!current.inStall) turn.stallCount++;
      current.inStall = true;
      turn.stallMs += gap;
    } else {
      current.inStall = false;
    }
    current.lastUpdateMs = now;
  }

  private endMessage(message: AgentMessage): void {
    const turn = this.turn;
    if (turn === undefined || !isAssistantMessage(message)) return;

    const current = turn.currentMessage;
    if (current !== null) {
      const endMs = this.now();
      turn.generationMs = endMs - turn.startMs;
      if (current.firstOutputMs === null && message.usage.output > 0) {
        turn.firstTokenMs ??= endMs;
      }
      turn.currentMessage = null;
    }
    turn.messages.push(message);
  }

  private endTurnAndCollect(): TurnTelemetry | undefined {
    const telemetry = this.endTurn();
    if (telemetry !== undefined && this.agentStartMs !== null) this.agentTurns.push(telemetry);
    return telemetry;
  }

  private endTurn(): TurnTelemetry | undefined {
    const turn = this.turn;
    this.turn = undefined;
    if (turn === undefined || turn.firstTokenMs === null || turn.messages.length === 0) return;

    const endMs = this.now();
    let inputTokens = 0;
    let outputTokens = 0;
    let totalTokens = 0;
    let costUsd = 0;
    for (const message of turn.messages) {
      inputTokens += message.usage.input;
      outputTokens += message.usage.output;
      totalTokens += message.usage.totalTokens;
      costUsd += message.usage.cost.total;
    }
    if (!EffectArray.every([inputTokens, outputTokens, totalTokens, costUsd], Number.isFinite)) {
      throw new Error("Invalid assistant usage in turn telemetry");
    }

    const measurementMs = outputTokens > 0 && turn.generationMs > 0 ? turn.generationMs : null;
    const tps = measurementMs === null ? null : round(outputTokens / (measurementMs / 1000), 1);
    const validCost = Number.isFinite(costUsd) && costUsd > 0;
    const validTokens = Number.isFinite(totalTokens) && totalTokens > 0;
    return {
      tps,
      ttftMs: turn.firstTokenMs - turn.startMs,
      totalMs: endMs - turn.startMs,
      inputTokens,
      outputTokens,
      stallMs: turn.stallMs,
      stallCount: turn.stallCount,
      rateUsdPerMTokens:
        validCost && validTokens ? round(costUsd / (totalTokens / 1_000_000), 2) : null,
      generationMs: turn.generationMs,
      totalTokens,
      costUsd: validCost ? costUsd : 0,
      measurementMs,
    };
  }

  private endAgent(): TurnTelemetry | undefined {
    const startMs = this.agentStartMs;
    const turns = this.agentTurns;
    this.agentStartMs = null;
    this.agentTurns = [];
    if (startMs === null || turns.length === 0) return;

    const outputTokens = EffectArray.reduce(turns, 0, (sum, turn) => sum + turn.outputTokens);
    const inputTokens = EffectArray.reduce(turns, 0, (sum, turn) => sum + turn.inputTokens);
    const totalTokens = EffectArray.reduce(turns, 0, (sum, turn) => sum + turn.totalTokens);
    const costUsd = EffectArray.reduce(turns, 0, (sum, turn) => sum + turn.costUsd);
    const stallMs = EffectArray.reduce(turns, 0, (sum, turn) => sum + turn.stallMs);
    const stallCount = EffectArray.reduce(turns, 0, (sum, turn) => sum + turn.stallCount);
    const generationMs = EffectArray.reduce(turns, 0, (sum, turn) => sum + turn.generationMs);
    const measurementMs = outputTokens > 0 && generationMs > 0 ? generationMs : null;
    const tps = measurementMs === null ? null : round(outputTokens / (measurementMs / 1000), 1);
    const validRate = costUsd > 0 && totalTokens > 0;
    return {
      tps,
      ttftMs: turns[0]?.ttftMs ?? 0,
      totalMs: this.now() - startMs,
      inputTokens,
      outputTokens,
      stallMs,
      stallCount,
      rateUsdPerMTokens: validRate ? round(costUsd / (totalTokens / 1_000_000), 2) : null,
      generationMs,
      totalTokens,
      costUsd,
      measurementMs,
    };
  }
}

function formatTurnDuration(ms: number): string {
  return ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : formatDuration(ms);
}

/** Notify fact → its telemetry config flag. */
const NOTIFY_FLAGS = {
  turnTps: "tps",
  turnTtft: "ttft",
  turnStalls: "stalls",
  turnDuration: "duration",
  turnTokens: "tokens",
  turnCostRate: "cost",
} as const satisfies Partial<Record<FactId, keyof TelemetryConfig>>;

/** True when the fact's telemetry switch is on. */
function notifyFactEnabled(fact: FactId, config: TelemetryConfig): boolean {
  const flag = (NOTIFY_FLAGS as Partial<Record<FactId, keyof TelemetryConfig>>)[fact];
  return flag !== undefined && config[flag];
}

/** The resolved notify parts, one text per enabled fact. */
function notifyParts(
  telemetry: TurnTelemetry,
  theme: Theme,
  config: TelemetryConfig,
  glyphs: IconGlyphs,
): { id: string; text: string }[] {
  const parts: { id: string; text: string }[] = [];
  const push = (id: string, text: string) => parts.push({ id, text });
  if (config.tps) {
    const value = telemetry.tps === null ? "—" : `${telemetry.tps.toFixed(1)} tok/s`;
    push(
      "turnTps",
      theme.fg(telemetry.tps === null ? "muted" : "accent", `${glyphs.speed} TPS ${value}`),
    );
  }
  if (config.ttft) {
    push(
      "turnTtft",
      theme.fg("text", `${glyphs.latency} TTFT ${formatTurnDuration(telemetry.ttftMs)}`),
    );
  }
  if (config.stalls && telemetry.stallMs > 0) {
    push(
      "turnStalls",
      theme.fg(
        "warning",
        `${glyphs.stall} stall ${telemetry.stallCount}x / ${formatTurnDuration(telemetry.stallMs)}`,
      ),
    );
  }
  if (config.duration) {
    push(
      "turnDuration",
      theme.fg("success", `${glyphs.done} ${formatTurnDuration(telemetry.totalMs)}`),
    );
  }
  if (config.tokens) {
    push(
      "turnTokens",
      `${theme.fg("accent", `${glyphs.input} ${fmtTokens(telemetry.inputTokens)}`)} ${theme.fg("dim", "|")} ${theme.fg("success", `${glyphs.output} ${fmtTokens(telemetry.outputTokens)}`)}`,
    );
  }
  if (config.cost && telemetry.rateUsdPerMTokens !== null) {
    push(
      "turnCostRate",
      theme.fg("warning", formatCost(glyphs.cost, telemetry.rateUsdPerMTokens, 2) + "/M"),
    );
  }
  return parts;
}

/** The notify surface's fact decisions, fitted by declared priority. */
export function planNotify(
  telemetry: TurnTelemetry,
  config: TelemetryConfig,
  width: number,
  glyphs: IconGlyphs,
  theme: Theme,
): readonly Decision[] {
  const cap = narrowCap(width);
  return fitSurface(
    EffectArray.filter(DECLARATIONS.notify, (declaration) =>
      notifyFactEnabled(declaration.fact, config),
    ),
    notifyParts(telemetry, theme, config, glyphs),
    width,
    {
      measure: visibleWidth,
      ...(cap === undefined ? {} : { maxPerLine: cap }),
      truncate: (text, grant, ellipsis) => truncateToWidth(text, grant, ellipsis),
    },
  );
}

/** The agent-settled notify line, or `""` when the surface switch is off. */
export function composeNotifyLine(
  telemetry: TurnTelemetry,
  input: {
    readonly theme: Theme;
    readonly config: TelemetryConfig;
    readonly iconMode: IconMode;
    readonly width: number;
  },
): string {
  if (!input.config.enabled) return "";
  const glyphs = resolveGlyphs(input.iconMode);
  return composeLine(
    planNotify(telemetry, input.config, input.width, glyphs, input.theme),
    input.width,
    (separator) => input.theme.fg("dim", separator),
  );
}

export class TurnTelemetryService extends Context.Service<
  TurnTelemetryService,
  {
    /** Synchronous: pi's event handlers and the notify call site are synchronous. */
    readonly handle: (event: TelemetryEvent) => TurnTelemetry | undefined;
    /** Session boundary: drop the open turn and the agent window (D6). */
    readonly reset: () => void;
  }
>()("@ftrdotdev/pi-tui/telemetry/TurnTelemetryService") {
  static layer(now: () => number = () => performance.now()): Layer.Layer<TurnTelemetryService> {
    return Layer.sync(TurnTelemetryService, () => {
      let tracker = new TurnTelemetryTracker(now);
      return TurnTelemetryService.of({
        handle: (event) => tracker.handle(event),
        reset: () => {
          tracker = new TurnTelemetryTracker(now);
        },
      });
    });
  }

  static readonly layerTest = (now?: () => number) => TurnTelemetryService.layer(now);
}
