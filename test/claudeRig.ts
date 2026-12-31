import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";

import { ClaudeHarness } from "../src/harness/claude/adapter.ts";
import type { ConnectorToolResult } from "../src/harness/fakeHarness.ts";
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
import { connectorToolHooks } from "./connectorToolHooks.ts";
import { QUESTION_CALL, REACHABLE_SERVER, UNREACHABLE_SERVER, type HarnessGuaranteeRig } from "./harnessGuaranteeSuite.ts";
import { reactiveQuery } from "./harnessReactiveQuery.ts";

const EMPTY_HOME = { HOME: mkdtempSync(join(tmpdir(), "crc-claude-home-")) };

export const claudeRig: HarnessGuaranteeRig = {
  makeSimpleHarness: () =>
    new ClaudeHarness({ query: reactiveQuery({ subTurns: [[init(), assistantText("hi"), result()]] }), env: {} }),

  makeErroringHarness: () =>
    new ClaudeHarness({
      query: scriptedQuery([init(), assistantText("working"), result()], {
        throwAfter: { count: 2, error: new Error("subprocess exited") },
      }).query,
      env: {},
    }),

  makeHangingHarness: () =>
    new ClaudeHarness({
      query: scriptedQuery([init(), assistantText("working")], { staysOpenAfterDrain: true }).query,
      env: {},
    }),

  makeQueueingHarness: () =>
    new ClaudeHarness({
      query: reactiveQuery({
        subTurns: [
          [init(), assistantText("first"), result()],
          [init("sdk-2"), assistantText("second"), result()],
        ],
      }),
      env: {},
    }),

  makeSteerableHarness: () =>
    new ClaudeHarness({
      query: reactiveQuery({
        subTurns: [
          [init(), assistantText("first")],
          [init("sdk-2"), assistantText("corrected"), result()],
        ],
      }),
      env: {},
    }),

  killsBackgroundTasks: true,
  makeBackgroundTaskHarness: () =>
    new ClaudeHarness({
      query: reactiveQuery({
        subTurns: [[init(), assistantText("starting"), taskStarted("bg-1")]],
        hangAfterLast: true,
      }),
      env: {},
    }),

  makeWakingBackgroundTaskHarness: () =>
    new ClaudeHarness({
      query: reactiveQuery({
        subTurns: [[init(), assistantText("starting"), taskStarted("bg-1"), result()]],
        selfStarted: [taskNotification("bg-1"), init(), assistantText("it finished"), result()],
        hangAfterLast: true,
      }),
      env: {},
    }),

  makeContextPercentageHarness: () => ({
    harness: new ClaudeHarness({
      query: reactiveQuery({
        subTurns: [[init(), assistantText("hi"), result()]],
        contextReadings: [{ totalTokens: 50_600, maxTokens: 200_000 }],
      }),
      env: {},
    }),
    percentage: 25,
  }),

  makeCompactingHarness: () => ({
    harness: new ClaudeHarness({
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

  makeLocalCommandHarness: () => {
    const turn: SDKMessage[] = [];
    const query = reactiveQuery({
      subTurns: [turn],
      onInput: (message) => {
        const ran = userMessageText(message) === "/usage";
        turn.push(init(), ran ? localCommandOutput("Total cost: $0.00") : assistantText("a reply"), result());
      },
      commands: [{ name: "usage", description: "Show session usage", argumentHint: "" }],
    });
    return { harness: new ClaudeHarness({ query, env: {} }), command: "usage" };
  },

  makeQuestionHarness: () => {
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
    return { harness: new ClaudeHarness({ query, env: {} }), answerText: () => answer };
  },

  ...connectorToolHooks(toolCallingHarness),

  makePromptHarness: () => {
    const received: string[] = [];
    const query = reactiveQuery({
      subTurns: [[init(), assistantText("hi"), result()]],
      onInput: (message) => received.push(userMessageText(message)),
    });
    return { harness: new ClaudeHarness({ query, env: {} }), promptText: () => received[0] };
  },

  makeRefusingHarness: () => ({
    harness: new ClaudeHarness({ query: scriptedQuery([]).query, env: EMPTY_HOME }),
    refused: { mcpServers: [{ name: "ide", type: "http", url: "https://mcp.test", headers: {} }] },
    item: "MCP server 'ide'",
  }),

  makeUnreachableServerHarness: () =>
    new ClaudeHarness({
      query: scriptedQuery([init(), assistantText("hi"), result()], {
        waitsForPrompt: true,
        mcpStatus: [
          { name: REACHABLE_SERVER, status: "connected" },
          { name: UNREACHABLE_SERVER, status: "failed", error: "ECONNREFUSED" },
        ],
      }).query,
      env: EMPTY_HOME,
    }),

  makeUndeclaredHarness: (projectDir) => {
    let given: { names: string[]; cwd?: string; env?: Options["env"] } | undefined;
    const { query } = scriptedQuery([init(), assistantText("hi"), result()], {
      onOptions: (options) => {
        given = { names: Object.keys(options).sort(), cwd: options.cwd, env: options.env };
      },
    });
    return {
      harness: new ClaudeHarness({ query, env: { ...EMPTY_HOME, A: "1" } }),
      given: () => given,
      undeclared: {
        names: ["abortController", "allowDangerouslySkipPermissions", "canUseTool", "cwd", "env", "hooks", "permissionMode", "systemPrompt"],
        cwd: projectDir,
        env: { ...EMPTY_HOME, A: "1" },
      },
    };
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
function toolCallingHarness(
  name: string,
  toolUseId: string,
  args: Record<string, unknown>,
): { harness: ClaudeHarness; toolResult(): ConnectorToolResult | undefined } {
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
  return { harness: new ClaudeHarness({ query, env: {} }), toolResult: () => seen };
}
