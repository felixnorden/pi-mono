import { createInterface } from "node:readline";

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });

const tools = [
  {
    name: "echo",
    description: "Echo text",
    inputSchema: { type: "object", properties: { text: { type: "string" } } },
  },
  {
    name: "add",
    description: "Add two numbers",
    inputSchema: {
      type: "object",
      properties: { a: { type: "number" }, b: { type: "number" } },
    },
  },
  { name: "big", description: "Return 25 KiB of text", inputSchema: { type: "object" } },
  { name: "slow", description: "Never answers", inputSchema: { type: "object" } },
];

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  if (message.method === "initialize") {
    return reply(message.id, {
      protocolVersion: message.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "demo", version: "0.0.0" },
    });
  }
  if (message.method === "ping") return reply(message.id, {});
  if (message.method === "tools/list") return reply(message.id, { tools });
  if (message.method === "tools/call") {
    const { name, arguments: args = {} } = message.params;
    if (name === "slow") return;
    const text =
      name === "echo"
        ? `echo:${args.text}`
        : name === "add"
          ? String(Number(args.a) + Number(args.b))
          : name === "big"
            ? "x".repeat(25600)
            : null;
    if (text === null) {
      return send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "no tool" } });
    }
    return reply(message.id, { content: [{ type: "text", text }] });
  }
  return send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "no method" } });
});
