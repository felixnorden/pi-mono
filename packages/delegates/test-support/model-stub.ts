/* oxlint-disable effecttsgo/async-function, effecttsgo/global-json, effecttsgo/new-promise, effecttsgo/node-builtin-import, effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-string -- this test endpoint imports no Effect module; the Node HTTP server is the protocol boundary it stands in for */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

/**
 * A local OpenAI chat-completions endpoint for a child that speaks pi-ai's
 * `openai-completions` client. The child resolves the frame's `baseUrl` to this
 * server, so a spawned child can take a real model turn with no provider call.
 */

/** One scripted answer, in the script's call order. */
export interface StubTurn {
  readonly text?: string;
  readonly toolCall?: {
    readonly name: string;
    readonly arguments: Record<string, unknown>;
  };
}

/** The OpenAI chat-completions request fields the tests read. */
export interface StubBody {
  readonly model?: string;
  readonly messages?: readonly unknown[];
}

/** One request the endpoint received, in call order. */
export interface StubRequest {
  readonly path: string;
  readonly authorization: string | undefined;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  /** The parsed JSON body, as the client sent it. */
  readonly body: StubBody | undefined;
}

export interface ModelStubOptions {
  /** One turn per request in call order; a request past the script answers 500. */
  readonly turns: readonly StubTurn[];
  /** The model name each chunk echoes; default `stub-model`. */
  readonly model?: string;
}

export interface ModelStub {
  /** The OpenAI-compatible base URL the frame carries as its `baseUrl`. */
  readonly url: string;
  /** Every request received, in call order. */
  readonly requests: readonly StubRequest[];
  close(): Promise<void>;
}

const readBody = (request: IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    let text = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      text += chunk;
    });
    request.on("end", () => resolve(text));
    request.on("error", reject);
  });

/** One SSE chunk for a streamed chat completion. */
const dataLine = (id: string, model: string, choices: readonly unknown[]): string =>
  `data: ${JSON.stringify({
    id,
    object: "chat.completion.chunk",
    created: 0,
    model,
    choices,
  })}\n\n`;

const writeTurn = (
  response: ServerResponse,
  id: string,
  model: string,
  callNumber: number,
  turn: StubTurn,
): void => {
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  if (turn.toolCall !== undefined) {
    const toolCall = turn.toolCall;
    response.write(
      dataLine(id, model, [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: `call_${callNumber}`,
                type: "function",
                function: {
                  name: toolCall.name,
                  arguments: JSON.stringify(toolCall.arguments),
                },
              },
            ],
          },
          finish_reason: null,
        },
      ]),
    );
    response.write(dataLine(id, model, [{ index: 0, delta: {}, finish_reason: "tool_calls" }]));
  } else {
    response.write(
      dataLine(id, model, [
        {
          index: 0,
          delta: { role: "assistant", content: turn.text ?? "" },
          finish_reason: null,
        },
      ]),
    );
    response.write(dataLine(id, model, [{ index: 0, delta: {}, finish_reason: "stop" }]));
  }
  response.write("data: [DONE]\n\n");
  response.end();
};

/**
 * Start the endpoint on an ephemeral loopback port. The caller closes it when the
 * test ends; each request consumes one turn from the script.
 */
export const startModelStub = async (options: ModelStubOptions): Promise<ModelStub> => {
  const model = options.model ?? "stub-model";
  const requests: StubRequest[] = [];
  let calls = 0;
  const server = createServer((request, response) => {
    const handle = async (): Promise<void> => {
      const raw = await readBody(request);
      const path = request.url ?? "/";
      calls += 1;
      const callNumber = calls;
      requests.push({
        path,
        authorization: request.headers.authorization,
        headers: request.headers,
        body: raw === "" ? undefined : JSON.parse(raw),
      });
      if (request.method !== "POST" || !path.endsWith("/chat/completions")) {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: `unexpected path ${path}` } }));
        return;
      }
      const turn = options.turns[callNumber - 1];
      if (turn === undefined) {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: `unexpected model call ${callNumber}` } }));
        return;
      }
      writeTurn(response, `chatcmpl-stub-${callNumber}`, model, callNumber, turn);
    };
    void handle().catch((error: unknown) => {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          error: { message: error instanceof Error ? error.message : String(error) },
        }),
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the model stub did not bind a TCP port");
  }
  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
        server.closeAllConnections?.();
      }),
  };
};
