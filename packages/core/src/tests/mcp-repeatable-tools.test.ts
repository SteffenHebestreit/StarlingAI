/**
 * Which tools of an MCP server a lost call may be sent to again: those the server itself marks as
 * reading only or as idempotent (mcp/client.ts, mcp/repeat-call.ts).
 */
import { expect, it } from "vitest";
import { connectMcpServer } from "../mcp/client.js";

const SERVER = `
const tools = [
  { name: "reads", annotations: { readOnlyHint: true } },
  { name: "sets", annotations: { readOnlyHint: false, idempotentHint: true } },
  { name: "sends", annotations: { readOnlyHint: false, idempotentHint: false } },
  { name: "says_nothing" },
].map((tool) => ({ ...tool, inputSchema: { type: "object" } }));
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === "initialize"
    ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } }
    : { tools };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
});
`;

it("keeps what the server says about calling a tool twice", async () => {
  const connection = await connectMcpServer("hints", { transport: "stdio", command: process.execPath, args: ["-e", SERVER], env: {}, autoStart: true } as Parameters<typeof connectMcpServer>[1]);
  try {
    expect(Object.fromEntries(connection.tools.map((tool) => [tool.name, tool.repeatable ?? false])))
      .toEqual({ reads: true, sets: true, sends: false, says_nothing: false });
  } finally {
    await connection.disconnect();
  }
});
