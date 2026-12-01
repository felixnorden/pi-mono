import { createServer } from "node:http";

createServer((request, response) => {
  if (request.method !== "POST") return response.writeHead(405).end();
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    const message = JSON.parse(body);
    const reply = (result) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    };
    if (message.id === undefined) return response.writeHead(202).end();
    if (message.method === "ping") return reply({});
    if (message.method === "initialize") {
      return reply({
        protocolVersion: message.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "demo-http", version: "0.0.0" },
      });
    }
    if (message.method === "tools/list") {
      return reply({
        tools: [{ name: "echo", inputSchema: { type: "object" } }],
      });
    }
    if (message.method === "tools/call") {
      return reply({
        content: [
          { type: "text", text: `http:${String(request.headers["x-demo-token"] ?? "none")}` },
        ],
      });
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "no" } }),
    );
  });
}).listen(8765, "127.0.0.1");
