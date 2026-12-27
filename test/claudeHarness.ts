import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";

import { ClaudeEngine } from "../src/engine/claude/adapter.ts";
import {
  assistantText,
  compactBoundary,
  connectToConnectorToolsServer,
  init,
  localCommandOutput,
  result,
  scriptedQuery,
  taskNotification,
  taskStarted,
  userMessageText,
} from "./claudeDoubles.ts";
import {
  ARCHIVE_FILE_CALL,
  LIST_SIBLINGS_CALL,
  QUESTION_CALL,
  SEND_DISPATCH_CALL,
  SHOW_IMAGE_CALL,
  type ConnectorToolResult,
  type EngineGuaranteeHarness,
} from "./engineGuaranteeSuite.ts";
import { reactiveQuery } from "./engineReactiveQuery.ts";

export const claudeHarness: EngineGuaranteeHarness = {
  makeSimpleEngine: () =>
    new ClaudeEngine({ query: reactiveQuery({ subTurns: [[init(), assistantText("hi"), result()]] }), env: {} }),

  makeErroringEngine: () =>
    new ClaudeEngine({
      query: scriptedQuery([init(), assistantText("working"), result()], {
        throwAfter: { count: 2, error: new Error("subprocess exited") },
      }).query,
      env: {},
    }),

  makeHangingEngine: () =>
    new ClaudeEngine({
      query: scriptedQuery([init(), assistantText("working")], { staysOpenAfterDrain: true }).query,
      env: {},
    }),

  makeQueueingEngine: () =>
    new ClaudeEngine({
      query: reactiveQuery({
        subTurns: [
          [init(), assistantText("first"), result()],
          [init("sdk-2"), assistantText("second"), result()],
        ],
      }),
      env: {},
    }),

  makeSteerableEngine: () =>
    new ClaudeEngine({
      query: reactiveQuery({
        subTurns: [
          [init(), assistantText("first")],
          [init("sdk-2"), assistantText("corrected"), result()],
        ],
      }),
      env: {},
    }),

  killsBackgroundTasks: true,
  makeBackgroundTaskEngine: () =>
    new ClaudeEngine({
      query: reactiveQuery({
        subTurns: [[init(), assistantText("starting"), taskStarted("bg-1")]],
        hangAfterLast: true,
      }),
      env: {},
    }),

  makeWakingBackgroundTaskEngine: () =>
    new ClaudeEngine({
      query: reactiveQuery({
        subTurns: [[init(), assistantText("starting"), taskStarted("bg-1"), result()]],
        selfStarted: [taskNotification("bg-1"), init(), assistantText("it finished"), result()],
        hangAfterLast: true,
      }),
      env: {},
    }),

  makeContextPercentageEngine: () => ({
    engine: new ClaudeEngine({
      query: reactiveQuery({
        subTurns: [[init(), assistantText("hi"), result()]],
        contextReadings: [{ totalTokens: 50_600, maxTokens: 200_000 }],
      }),
      env: {},
    }),
    percentage: 25,
  }),

  makeCompactingEngine: () => ({
    engine: new ClaudeEngine({
      query: reactiveQuery({
        subTurns: [
          [init(), assistantText("hi"), result()],
          [init(), compactBoundary(), result()],
        ],
        contextReadings: [
          { totalTokens: 160_000, maxTokens: 200_000 },
          { totalTokens: 31_400, maxTokens: 200_000 },
          { totalTokens: 36_000, maxTokens: 200_000 },
        ],
      }),
      env: {},
    }),
    prompts: ["hello", "/compact"],
    compacted: 16,
    ended: 18,
  }),

  makeLocalCommandEngine: () => {
    const turn: SDKMessage[] = [];
    const query = reactiveQuery({
      subTurns: [turn],
      onInput: (message) => {
        const ran = userMessageText(message) === "/usage";
        turn.push(init(), ran ? localCommandOutput("Total cost: $0.00") : assistantText("a reply"), result());
      },
      commands: [{ name: "usage", description: "Show session usage", argumentHint: "" }],
    });
    return { engine: new ClaudeEngine({ query, env: {} }), command: "usage" };
  },

  makeQuestionEngine: () => {
    const { toolUseId, questions } = QUESTION_CALL;
    let answer: string | undefined;
    let options: Options | undefined;
    const asking = toolMessage("assistant", { type: "tool_use", id: toolUseId, name: "AskUserQuestion", input: { questions } });
    const answered = toolMessage("user", { type: "tool_result", tool_use_id: toolUseId, content: "answered" });
    const { query } = scriptedQuery([init(), asking, answered, assistantText("done"), result()], {
      onOptions: (o) => {
        options = o;
      },
      onYield: async (m) => {
        if (m !== answered) return;
        // The SDK gives each request a signal of its own, aborted when the query is.
        const request = new AbortController();
        options!.abortController!.signal.addEventListener("abort", () => request.abort(), { once: true });
        const reply = await options!.canUseTool!(
          "AskUserQuestion",
          { questions },
          { signal: request.signal, toolUseID: toolUseId, requestId: "request-1" },
        );
        if (reply?.behavior === "allow") answer = JSON.stringify(reply.updatedInput?.answers);
      },
    });
    return { engine: new ClaudeEngine({ query, env: {} }), answerText: () => answer };
  },

  makeShowImageEngine: () => {
    const { toolUseId, path, caption } = SHOW_IMAGE_CALL;
    return toolCallingEngine("show_image", toolUseId, { path, caption });
  },

  makeArchiveFileEngine: () => {
    const { toolUseId, path } = ARCHIVE_FILE_CALL;
    return toolCallingEngine("archive_file", toolUseId, { path });
  },

  makeListSiblingsEngine: () => toolCallingEngine("list_siblings", LIST_SIBLINGS_CALL.toolUseId, {}),

  makeSendDispatchEngine: () => {
    const { toolUseId, to, text } = SEND_DISPATCH_CALL;
    return toolCallingEngine("send_dispatch", toolUseId, { to, text });
  },

  makePromptEngine: () => {
    const received: string[] = [];
    const query = reactiveQuery({
      subTurns: [[init(), assistantText("hi"), result()]],
      onInput: (message) => received.push(userMessageText(message)),
    });
    return { engine: new ClaudeEngine({ query, env: {} }), promptText: () => received[0] };
  },
};

function toolMessage(role: "assistant" | "user", block: Record<string, unknown>): SDKMessage {
  return { type: role, message: { role, content: [block] } } as unknown as SDKMessage;
}

/**
 * The model's call goes to the in-process MCP server the adapter handed the
 * SDK, over the same protocol the real CLI speaks to it, before the rest of
 * the Turn reaches the adapter.
 */
function toolCallingEngine(
  name: string,
  toolUseId: string,
  args: Record<string, unknown>,
): { engine: ClaudeEngine; toolResult(): ConnectorToolResult | undefined } {
  let seen: ConnectorToolResult | undefined;
  let options: Options | undefined;
  const calling = assistantText("calling the tool");
  const { query } = scriptedQuery([init(), calling, assistantText("done"), result()], {
    onOptions: (o) => {
      options = o;
    },
    onYield: async (m) => {
      if (m !== calling) return;
      const client = await connectToConnectorToolsServer(options);
      const reply = await client.callTool({ name, arguments: args, _meta: { "claudecode/toolUseId": toolUseId } });
      await client.close();
      const [first] = reply.content as { type: string; text?: string }[];
      seen = { text: first?.text ?? "", isError: reply.isError === true };
    },
  });
  return { engine: new ClaudeEngine({ query, env: {} }), toolResult: () => seen };
}
