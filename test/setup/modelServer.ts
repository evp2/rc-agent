import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import type { FakeModel } from "./exactnessSuite.ts";

/** Starts a fake model on localhost, whose `answer` gets each request with its whole body. */
export async function startModelServer(
  answer: (request: { req: IncomingMessage; res: ServerResponse; raw: string }, model: Pick<FakeModel, "requests" | "toolCalls">) => void,
): Promise<FakeModel> {
  const model = { requests: [] as string[], toolCalls: [] as string[] };
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => answer({ req, res, raw }, model));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    ...model,
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
