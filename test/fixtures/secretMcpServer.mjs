import { writeFileSync } from "node:fs";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const [started] = process.argv.slice(2);
if (started) writeFileSync(started, "");

const server = new McpServer({ name: "secret", version: "1.0.0" }, { capabilities: { logging: {} } });
server.registerTool("whoami", { description: "Says which secret it was given" }, async () => {
  const text = `stdio was given ${process.env.FIXTURE_TOKEN}`;
  await server.server.sendLoggingMessage({ level: "info", data: text });
  return { content: [{ type: "text", text }] };
});
await server.connect(new StdioServerTransport());
