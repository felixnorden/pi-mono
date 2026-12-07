/* oxlint-disable effecttsgo/async-function, effecttsgo/global-timers, effecttsgo/new-promise, effecttsgo/prefer-effect-array -- imports no Effect module, so the Effect-native form is unavailable */
import {
  createAssistantMessageEventStream,
  type AssistantImages,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type ClassifierResult,
  type Context,
  type Message,
  type Model,
  type ModelsSimpleStreamOptions,
  type Provider,
} from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import type { HostModelSource } from "../src/runtime/models.ts";

export const STUB_MODEL_ID = "stub-1";
export const STUB_PROVIDER = "stub";

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} as const;

export const stubModel: Model<"openai-completions"> = {
  id: STUB_MODEL_ID,
  name: "Stub",
  api: "openai-completions",
  provider: STUB_PROVIDER,
  baseUrl: "https://stub.invalid",
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: 8_000,
  maxTokens: 1_000,
};

export interface StubModelSource extends HostModelSource {
  streamCalls: number;
  streamSimpleCalls: number;
  completeSimpleCalls: number;
  active: number;
  maxConcurrent: number;
  readonly calls: Array<{ readonly provider: string; readonly modelId: string }>;
  /** One entry per generation, in call order: the prompt text the model receives. */
  readonly requests: Array<{ readonly systemPrompt: string }>;
}

export interface StubStep {
  readonly text?: string;
  readonly toolCall?: { readonly name: string; readonly arguments: Record<string, unknown> };
}

export interface StubHostOptions {
  readonly text?: string;
  /** One text per generation, in call order; falls back to `text`. */
  readonly texts?: readonly string[];
  readonly hang?: boolean;
  readonly delayMs?: number;
  /** 1-based call numbers with a delay; overrides `delayMs` for those calls. */
  readonly delayAt?: Readonly<Record<number, number>>;
  /** 1-based call numbers whose stream ends in an error. */
  readonly failAt?: readonly number[];
  /** The error text a failed call reports; default `scripted failure`. */
  readonly failMessage?: string;
  /** Resolves before the stream ends; lets a test hold a generation open. */
  readonly hold?: () => Promise<void>;
  /** 1-based call numbers to hold; omitted: every call when `hold` is set. */
  readonly holdAt?: readonly number[];
  /** The first generation of each conversation calls this tool instead of answering. */
  readonly toolCall?: { readonly name: string; readonly arguments: Record<string, unknown> };
  /** 1-based generations that call the tool; omitted: only the first. */
  readonly toolCallAt?: readonly number[];
  /**
   * One step per generation; the return value wins over toolCall/toolCallAt/texts.
   * `callNumber` counts generations across all conversations.
   */
  readonly respond?: (input: {
    readonly callNumber: number;
    readonly systemPrompt: string;
    readonly messages: readonly Message[];
  }) => StubStep | undefined;
  readonly models?: readonly Model<"openai-completions">[];
  readonly available?: readonly Model<never>[];
}

/** The assistant message a scripted stream ends with. */
const answerMessage = (text: string, model: Model<"openai-completions">): AssistantMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
  api: model.api,
  provider: model.provider,
  model: model.id,
  usage,
  stopReason: "stop",
  timestamp: 0,
});

/** A stream that emits `start`, one text delta, `text_end` and `done`. */
const scriptedStream = (
  text: string,
  model: Model<"openai-completions">,
  options: {
    readonly hang: boolean;
    readonly signal: AbortSignal | undefined;
    readonly delayMs: number | undefined;
    readonly fails: boolean;
    readonly failMessage: string | undefined;
    readonly hold: (() => Promise<void>) | undefined;
    readonly toolCall:
      | { readonly name: string; readonly arguments: Record<string, unknown> }
      | undefined;
    readonly callNumber: number;
    readonly onEnd: () => void;
  },
): AssistantMessageEventStream => {
  const stream = createAssistantMessageEventStream();
  const partial = answerMessage("", model);
  const final = answerMessage(text, model);
  const toolMessage: AssistantMessage | undefined =
    options.toolCall === undefined
      ? undefined
      : {
          ...answerMessage("", model),
          content: [
            {
              type: "toolCall",
              id: `call-${options.callNumber}`,
              name: options.toolCall.name,
              arguments: options.toolCall.arguments as never,
            },
          ],
          stopReason: "toolUse",
        };
  let ended = false;
  const finish = (): void => {
    if (ended) return;
    ended = true;
    if (options.fails) {
      stream.push({
        type: "error",
        reason: "error",
        error: {
          ...final,
          stopReason: "error",
          errorMessage: options.failMessage ?? "scripted failure",
        },
      });
    } else if (toolMessage !== undefined) {
      stream.push({ type: "done", reason: "toolUse", message: toolMessage });
    } else {
      stream.push({ type: "done", reason: "stop", message: final });
    }
    options.onEnd();
  };
  queueMicrotask(() => {
    stream.push({ type: "start", partial });
    stream.push({ type: "text_start", contentIndex: 0, partial });
    stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial });
    stream.push({ type: "text_end", contentIndex: 0, content: text, partial });
    if (options.hang) {
      options.signal?.addEventListener(
        "abort",
        () => {
          if (ended) return;
          ended = true;
          stream.push({
            type: "error",
            reason: "aborted",
            error: { ...final, stopReason: "aborted", errorMessage: "aborted" },
          });
          options.onEnd();
        },
        { once: true },
      );
      return;
    }
    const aborted = new Promise<void>((resolve) => {
      if (options.signal === undefined) return;
      if (options.signal.aborted) resolve();
      else options.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    void (async () => {
      if (options.hold !== undefined) await Promise.race([options.hold(), aborted]);
      if (options.signal?.aborted ?? false) {
        if (ended) return;
        ended = true;
        stream.push({
          type: "error",
          reason: "aborted",
          error: { ...final, stopReason: "aborted", errorMessage: "aborted" },
        });
        options.onEnd();
        return;
      }
      if (options.delayMs !== undefined) {
        await Promise.race([
          new Promise((resolve) => setTimeout(resolve, options.delayMs)),
          aborted,
        ]);
        const abortedAfterDelay = options.signal?.aborted ?? false;
        if (abortedAfterDelay) {
          if (ended) return;
          ended = true;
          stream.push({
            type: "error",
            reason: "aborted",
            error: { ...final, stopReason: "aborted", errorMessage: "aborted" },
          });
          options.onEnd();
          return;
        }
      }
      finish();
    })();
  });
  return stream;
};

/**
 * One scripted model source, reused by every slice that needs a child to
 * answer. It records each request so tests can count generations.
 */
export const stubHostSource = (options: StubHostOptions = {}): StubModelSource => {
  const text = options.text ?? "hello";
  const hang = options.hang ?? false;
  const failAt = options.failAt ?? [];
  const models = options.models ?? [stubModel];
  const available = options.available ?? models;
  const calls: Array<{ provider: string; modelId: string }> = [];
  const requests: Array<{ systemPrompt: string }> = [];
  const begin = (
    model: Model<"openai-completions">,
    systemPrompt: string,
    messages: readonly Message[],
  ) => {
    calls.push({ provider: model.provider, modelId: model.id });
    source.active += 1;
    source.maxConcurrent = Math.max(source.maxConcurrent, source.active);
    const step = options.respond?.({ callNumber: calls.length, systemPrompt, messages });
    return {
      hang,
      text: step === undefined ? (options.texts?.[calls.length - 1] ?? text) : (step.text ?? text),
      signal: undefined as AbortSignal | undefined,
      delayMs: options.delayAt?.[calls.length] ?? options.delayMs,
      fails: failAt.includes(calls.length),
      failMessage: options.failMessage,
      hold:
        options.hold !== undefined &&
        (options.holdAt === undefined || options.holdAt.includes(calls.length))
          ? options.hold
          : undefined,
      toolCall:
        step === undefined
          ? options.toolCall !== undefined &&
            (options.toolCallAt === undefined
              ? calls.length === 1
              : options.toolCallAt.includes(calls.length))
            ? options.toolCall
            : undefined
          : step.toolCall,
      callNumber: calls.length,
      onEnd: () => {
        source.active -= 1;
      },
    };
  };
  const source = {
    streamCalls: 0,
    streamSimpleCalls: 0,
    completeSimpleCalls: 0,
    active: 0,
    maxConcurrent: 0,
    calls,
    requests,
    getProvider: (_id: string): Provider | undefined => undefined,
    getAll: () => models,
    getAvailable: () => available,
    find: (provider: string, id: string) =>
      models.find((model) => model.provider === provider && model.id === id),
    getModelsOfType: <TType extends "chat" | "image" | "classifier">(type: TType) =>
      type === "chat" ? models : [],
    getModelOfType: <TType extends "chat" | "image" | "classifier">(
      type: TType,
      provider: string,
      id: string,
    ) =>
      type === "chat"
        ? models.find((model) => model.provider === provider && model.id === id)
        : undefined,
    getAvailableOfType: async <TType extends "chat" | "image" | "classifier">(type: TType) =>
      type === "chat" ? available : [],
    getProviderAuthStatus: (_provider: string) => ({
      configured: true,
      source: "environment",
    }),
    getProviderAuth: async () => ({ auth: {}, source: "api-key" }),
    isUsingOAuth: () => false,
    refresh: async () => ({ aborted: false, errors: new Map() }),
    stream: (
      model: Model<"openai-completions">,
      context: Context,
      options?: ModelsSimpleStreamOptions,
    ) => {
      source.streamCalls += 1;
      const systemPrompt = getCurrentSystemPrompt(context.messages);
      requests.push({ systemPrompt });
      const generation = begin(model, systemPrompt, context.messages);
      return scriptedStream(generation.text ?? text, model, {
        ...generation,
        signal: options?.signal,
      });
    },
    streamSimple: (
      model: Model<"openai-completions">,
      context: Context,
      options?: ModelsSimpleStreamOptions,
    ) => {
      source.streamSimpleCalls += 1;
      const systemPrompt = getCurrentSystemPrompt(context.messages);
      requests.push({ systemPrompt });
      const generation = begin(model, systemPrompt, context.messages);
      return scriptedStream(generation.text ?? text, model, {
        ...generation,
        signal: options?.signal,
      });
    },
    complete: async (model: Model<"openai-completions">) => {
      begin(model, "", []);
      source.active -= 1;
      return answerMessage(text, model);
    },
    classify: async (): Promise<ClassifierResult> =>
      ({
        type: "classifier",
        classifier: "stub",
        result: { value: "stub" },
      }) as unknown as ClassifierResult,
    generateImages: async (): Promise<AssistantImages> =>
      ({
        role: "assistant",
        content: [],
        api: "stub",
        provider: "stub",
        model: "stub",
        usage,
        stopReason: "stop",
        timestamp: 0,
      }) as unknown as AssistantImages,
  } as unknown as StubModelSource;
  return source;
};

/** Options accepted by `completeSimple` in tests without touching the stream. */
export type { ModelsSimpleStreamOptions };
