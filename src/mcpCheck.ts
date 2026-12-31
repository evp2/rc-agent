import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";

import type { DeclaredMcpServer } from "./harness/types";
import { maskSecrets } from "./harnessSetup";
import { withoutCredentials } from "./repositoryCache";
import { CONNECTOR_VERSION } from "./version";

const CLOSE_TIMEOUT_MS = 5000;
const REASON_LENGTH = 300;

export type McpCheck = { tools: number } | { failed: string };

/** Connects once with the connector's own client, running a stdio server in `cwd`. The reason for a failure is safe to show. */
export async function checkMcpServer(server: DeclaredMcpServer, options: { cwd: string; secrets: string[]; timeoutMs: number }): Promise<McpCheck> {
  const { cwd, secrets, timeoutMs } = options;
  let stderr = "";
  const transport = transportTo(server, cwd, (chunk) => (stderr += chunk));
  const closed = new Promise<void>((resolve) => (transport.onclose = resolve));
  const client = new Client({ name: "rc-agent", version: CONNECTOR_VERSION });

  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs / 1000}s`)), timeoutMs);
  });
  let tools: number | undefined;
  let error: unknown;
  try {
    tools = await Promise.race([countTools(client, transport, timeoutMs), deadline]);
  } catch (e) {
    error = e;
  } finally {
    clearTimeout(timer);
  }
  await transport.close().catch(() => undefined);
  // A client that fails to connect closes the transport itself, and then `close()` returns before the program has ended.
  await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, CLOSE_TIMEOUT_MS).unref())]);

  if (tools !== undefined) return { tools };
  const said = shown(stderr, secrets).slice(-REASON_LENGTH);
  return { failed: shown(reasonFor(error), secrets).slice(0, REASON_LENGTH) + (said ? `; it printed: ${said}` : "") };
}

function transportTo(server: DeclaredMcpServer, cwd: string, onStderr: (chunk: string) => void): Transport {
  if (server.type === "stdio") {
    const { command, args, env } = server;
    const transport = new StdioClientTransport({ command, args, env: { ...definedIn(process.env), ...env }, cwd, stderr: "pipe" });
    transport.stderr?.on("data", (chunk) => onStderr(String(chunk)));
    return transport;
  }
  const options = { requestInit: { headers: server.headers } };
  return server.type === "http"
    ? new StreamableHTTPClientTransport(new URL(server.url), options)
    : new SSEClientTransport(new URL(server.url), options);
}

async function countTools(client: Client, transport: Transport, timeout: number): Promise<number> {
  await client.connect(transport, { timeout });
  if (!client.getServerCapabilities()?.tools) return 0;
  let count = 0;
  let cursor: string | undefined;
  do {
    const page = await client.request({ method: "tools/list", params: { cursor } }, ListToolsResultSchema, { timeout });
    count += page.tools.length;
    cursor = page.nextCursor;
  } while (cursor);
  return count;
}

function reasonFor(error: unknown): string {
  const { message, code, cause } = error as Error & { code?: unknown; cause?: Error & { code?: unknown } };
  if (code === 401) return "it answered 401 Unauthorized, so it needs a sign-in or a valid Authorization header";
  return cause ? `${message}: ${cause.message || String(cause.code)}` : message;
}

/** Masks before anything is cut or joined, so that no part of a secret is left. */
function shown(text: string, secrets: string[]): string {
  return withoutCredentials(maskSecrets(secrets, text)).replace(/[\s\p{Cc}]+/gu, " ").trim();
}

function definedIn(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}
