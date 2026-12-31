import { randomUUID } from "node:crypto";

import type { FakeModel } from "./exactnessSuite.ts";
import { startModelServer } from "./modelServer.ts";

/** Answers in one piece or as a stream, whichever the request asks for. `toCall` gives the tool call for a name from `toolCalls`. */
export async function startOpenAiModel(
  toCall: (name: string) => { name: string; args: object } = (name) => ({ name, args: {} }),
): Promise<FakeModel> {
  return startModelServer(({ res, raw }, { requests, toolCalls }) => {
    requests.push(raw);
    const { model, stream } = JSON.parse(raw) as { model: string; stream?: boolean };
    const next = toolCalls.shift();
    const tool = next && toCall(next);
    const message = tool
      ? { role: "assistant", content: null, tool_calls: [{ index: 0, id: `call_${randomUUID()}`, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] }
      : { role: "assistant", content: "ok" };
    const finish = tool ? "tool_calls" : "stop";
    const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
    const base = { id: `chatcmpl-${requests.length}`, created: 0, model };
    if (!stream) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason: finish }], usage }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: object, finish_reason: string | null) =>
      res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    send(message, null);
    send({}, finish);
    res.end("data: [DONE]\n\n");
  });
}
