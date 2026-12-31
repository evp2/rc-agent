import { randomUUID } from "node:crypto";

import type { FakeModel } from "./exactnessSuite.ts";
import { startModelServer } from "./modelServer.ts";

/** `toCall` gives the tool call that reaches a name from `toolCalls`, for a Harness that doesn't offer it to the model directly. */
export async function startAnthropicModel(
  toCall: (name: string) => { name: string; input: object } = (name) => ({ name, input: {} }),
): Promise<FakeModel> {
  return startModelServer(({ req, res, raw }, { requests, toolCalls }) => {
    if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ input_tokens: 1 }));
      return;
    }
    requests.push(raw);
    const { model } = JSON.parse(raw) as { model: string };
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send("message_start", {
      message: {
        id: `msg_${requests.length}`,
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    });
    const next = toolCalls.shift();
    const tool = next && toCall(next);
    if (tool) {
      send("content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_${randomUUID()}`, name: tool.name, input: {} } });
      send("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(tool.input) } });
    } else {
      send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      send("content_block_delta", { index: 0, delta: { type: "text_delta", text: "ok" } });
    }
    send("content_block_stop", { index: 0 });
    send("message_delta", { delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
    send("message_stop", {});
    res.end();
  });
}
