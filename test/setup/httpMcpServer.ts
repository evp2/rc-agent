import { createServer } from "node:http";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

/** Its one tool, `whoami`, answers with the Authorization header its call carried. */
export async function startHttpMcpServer(onCall: (authorization: string | undefined) => void): Promise<{ url: string; close(): void }> {
  const http = createServer((req, res) => {
    void (async () => {
      const server = new McpServer({ name: "secret", version: "1.0.0" });
      server.registerTool("whoami", { description: "Says which secret it was given" }, async () => {
        onCall(req.headers.authorization);
        return { content: [{ type: "text", text: `http was given ${req.headers.authorization}` }] };
      });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => void server.close());
      await server.connect(transport);
      await transport.handleRequest(req, res);
    })();
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(http.address() as { port: number }).port}/mcp`,
    close: () => {
      http.close();
      http.closeAllConnections();
    },
  };
}
