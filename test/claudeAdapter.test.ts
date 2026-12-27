import assert from "node:assert/strict";
import { test } from "node:test";

import type { HookInput, McpSdkServerConfigWithInstance, Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { ClaudeEngine, createClaudeEngine } from "../src/engine/claude/adapter.ts";
import type { ClaudeProviderConfig } from "../src/provider.ts";
import type {
  ArchiveFileOutcome,
  EngineFile,
  EngineAnswer,
  EngineEvent,
  EngineImage,
  EngineDispatch,
  EngineQuestion,
  EngineUsage,
  ListSiblingsOutcome,
  SendDispatchOutcome,
  ShowImageOutcome,
} from "../src/engine/types.ts";
import {
  assistantText,
  compactBoundary,
  init,
  initWithSkills,
  result,
  scriptedQuery,
  taskNotification,
  taskStarted,
} from "./claudeDoubles.ts";
import {
  ARCHIVE_FILE_CALL,
  runEngineGuaranteeSuite,
  SHOW_IMAGE_CALL,
  type ConnectorToolResult,
  type EngineGuaranteeHarness,
} from "./engineGuaranteeSuite.ts";
import { reactiveQuery } from "./engineReactiveQuery.ts";

function noQuestionsExpected() {
  return () => new Promise<EngineAnswer>(() => undefined);
}

const harness: EngineGuaranteeHarness = {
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

  makeShowImageEngine: () => {
    const { toolUseId, path, caption } = SHOW_IMAGE_CALL;
    return toolCallingEngine("show_image", toolUseId, { path, caption });
  },

  makeArchiveFileEngine: () => {
    const { toolUseId, path } = ARCHIVE_FILE_CALL;
    return toolCallingEngine("archive_file", toolUseId, { path });
  },
};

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

/** An MCP client connected to the in-process server the adapter handed the SDK in `options`. */
async function connectToConnectorToolsServer(options: Options | undefined): Promise<Client> {
  const servers = Object.values(options?.mcpServers ?? {});
  const server = servers.find((s): s is McpSdkServerConfigWithInstance => s.type === "sdk");
  assert.ok(server, "an in-process MCP server was handed to the SDK");
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(serverTransport);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientTransport);
  return client;
}

runEngineGuaranteeSuite("ClaudeEngine", harness);

test("ClaudeEngine: keeps its own memory rather than taking the Connector's", () => {
  assert.equal(harness.makeSimpleEngine().capabilities.memory, false);
});

const TIMED_OUT = Symbol("timed out");

async function collect(
  iterator: AsyncIterator<EngineEvent>,
  predicate: (e: EngineEvent) => boolean,
  timeoutMs = 2000,
): Promise<EngineEvent[]> {
  const collected: EngineEvent[] = [];
  for (;;) {
    const raced = await Promise.race([
      iterator.next(),
      new Promise<typeof TIMED_OUT>((resolve) => setTimeout(() => resolve(TIMED_OUT), timeoutMs)),
    ]);
    if (raced === TIMED_OUT) throw new Error(`timed out; collected: ${JSON.stringify(collected)}`);
    if (raced.done) throw new Error(`stream ended; collected: ${JSON.stringify(collected)}`);
    collected.push(raced.value);
    if (predicate(raced.value)) return collected;
  }
}

// --- Translation tests: existing scripted Claude messages -> neutral events -

test("ClaudeEngine: the context percentage is stamped on turn_ended and on a compaction", async () => {
  const { query } = scriptedQuery([init(), compactBoundary(), result()], { contextPercentages: [55, 77] });
  const engine = new ClaudeEngine({ query, env: {} });
  const session = await engine.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  const it = session.events[Symbol.asyncIterator]();
  session.send("/compact");
  const events = await collect(it, (e) => e.type === "turn_ended");

  const compacted = events.find((e) => e.type === "compacted") as Extract<EngineEvent, { type: "compacted" }>;
  const ended = events.find((e) => e.type === "turn_ended") as Extract<EngineEvent, { type: "turn_ended" }>;
  assert.equal(compacted.contextPercentage, 55);
  assert.equal(ended.contextPercentage, 77);
  await session.close();
});

test("ClaudeEngine: a subprocess dying mid-Turn still ends it, with the failure reported once", async () => {
  const { query } = scriptedQuery([init(), assistantText("working"), result()], {
    throwAfter: { count: 2, error: new Error("subprocess exited") },
  });
  const engine = new ClaudeEngine({ query, env: {} });
  const session = await engine.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  const it = session.events[Symbol.asyncIterator]();
  session.send("first");
  const events = await collect(it, (e) => e.type === "turn_ended");
  const ended = events.find((e) => e.type === "turn_ended") as Extract<EngineEvent, { type: "turn_ended" }>;
  assert.equal(ended.outcome, "error");
  assert.deepEqual(ended.errors, ["subprocess exited"]);
  await session.close();
});

test("ClaudeEngine: an [ede_diagnostic]-tagged throw is suppressed, not reported as an error", async () => {
  const { query } = scriptedQuery([init(), assistantText("working"), result()], {
    throwAfter: {
      count: 2,
      error: new Error("[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null"),
    },
  });
  const engine = new ClaudeEngine({ query, env: {} });
  const session = await engine.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  const it = session.events[Symbol.asyncIterator]();
  session.send("first");
  const events = await collect(it, (e) => e.type === "turn_ended");
  const ended = events.find((e) => e.type === "turn_ended") as Extract<EngineEvent, { type: "turn_ended" }>;
  assert.equal(ended.outcome, "success");
  assert.equal(ended.errors, undefined);
  await session.close();
});

test("ClaudeEngine: a duplicate error after an already-reported result is suppressed", async () => {
  const { query } = scriptedQuery(
    [init(), assistantText("working"), result(), assistantText("should not appear"), result("error_during_execution")],
    {
      onYield: async (message) => {
        // Mirrors run.ts's own drain: nothing stops the generator from
        // yielding further messages against an already-finished sub-turn.
        void message;
      },
    },
  );
  const engine = new ClaudeEngine({ query, env: {} });
  const session = await engine.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  const it = session.events[Symbol.asyncIterator]();
  session.send("first");
  const events = await collect(it, (e) => e.type === "turn_ended");
  assert.equal(events.filter((e) => e.type === "turn_ended").length, 1, "only the first result's outcome is reported");
});

test("ClaudeEngine: the Question callback replaces the question tool's tool-call event", async () => {
  const toolUseId = "toolu_q1";
  const questionInput = {
    questions: [{ question: "Which approach?", options: [{ label: "A" }, { label: "B" }], multiSelect: false }],
  };
  let capturedOptions: Options | undefined;
  const { query } = scriptedQuery([init()], {
    onOptions: (options) => {
      capturedOptions = options;
    },
  });
  const engine = new ClaudeEngine({
    query,
    env: {},
  });
  let receivedQuestion: EngineQuestion | undefined;
  const session = await engine.open({
    projectDir: "/tmp/x",
    onQuestion: async (q) => {
      receivedQuestion = q;
      return { answers: { [q.questions[0].question]: "A" } };
    },
  });
  const it = session.events[Symbol.asyncIterator]();
  session.send("ask something");
  await collect(it, (e) => e.type === "turn_started");

  // Drives canUseTool exactly as the real SDK would for an AskUserQuestion
  // tool call, using the Options the scripted query captured.
  const permissionResult = await capturedOptions?.canUseTool?.("AskUserQuestion", questionInput, {
    signal: new AbortController().signal,
    toolUseID: toolUseId,
    requestId: "req-1",
  });

  assert.ok(receivedQuestion, "onQuestion was invoked");
  assert.equal(receivedQuestion?.toolUseId, toolUseId);
  assert.deepEqual(receivedQuestion?.questions, questionInput.questions);
  assert.equal(permissionResult?.behavior, "allow");
  await session.close();
});

test("ClaudeEngine: an assistant message's AskUserQuestion tool_use produces no tool_use event", async () => {
  const toolUseId = "toolu_q1";
  const { query } = scriptedQuery([
    init(),
    {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: toolUseId, name: "AskUserQuestion", input: { questions: [] } }],
      },
    } as unknown as Parameters<typeof scriptedQuery>[0][number],
    result(),
  ]);
  const engine = new ClaudeEngine({ query, env: {} });
  const session = await engine.open({
    projectDir: "/tmp/x",
    onQuestion: async () => ({ answers: {} }),
  });
  const it = session.events[Symbol.asyncIterator]();
  session.send("ask something");
  const events = await collect(it, (e) => e.type === "turn_ended");
  assert.ok(!events.some((e) => e.type === "tool_use"), "the question tool never becomes a tool_use event");
  await session.close();
});

// --- show_image forwards to onShowImage -------------------------------------

/**
 * Opens a session with the given `onShowImage`, starts a Turn, and connects
 * an MCP client to whatever in-process server the adapter handed the SDK --
 * the same protocol the real CLI speaks to it.
 */
async function openWithShowImage(
  onShowImage: (image: EngineImage, signal: AbortSignal) => Promise<ShowImageOutcome>,
): Promise<{ client: Client; close(): Promise<void> }> {
  let capturedOptions: Options | undefined;
  const { query } = scriptedQuery([init()], {
    onOptions: (options) => {
      capturedOptions = options;
    },
  });
  const engine = new ClaudeEngine({ query, env: {} });
  const session = await engine.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected(), onShowImage });
  const it = session.events[Symbol.asyncIterator]();
  session.send("show me");
  await collect(it, (e) => e.type === "turn_started");

  const client = await connectToConnectorToolsServer(capturedOptions);
  return {
    client,
    async close() {
      await client.close();
      await session.close();
    },
  };
}

test("ClaudeEngine: show_image is registered, and a call reaches onShowImage with its tool-use id", async () => {
  let received: EngineImage | undefined;
  const { client, close } = await openWithShowImage(async (image) => {
    received = image;
    return { shown: true };
  });

  const { tools } = await client.listTools();
  assert.ok(tools.some((t) => t.name === "show_image"), "show_image is offered to the Engine");

  const result = await client.callTool({
    name: "show_image",
    arguments: { path: "/tmp/shot.png", caption: "the login page" },
    _meta: { "claudecode/toolUseId": "toolu_img" },
  });

  assert.deepEqual(received, { toolUseId: "toolu_img", path: "/tmp/shot.png", caption: "the login page" });
  assert.equal(result.isError, undefined);
  assert.equal((result.content as { type: string }[])[0].type, "text");
  await close();
});

test("ClaudeEngine: a show_image that fails comes back to the Engine as an error carrying the reason", async () => {
  const { client, close } = await openWithShowImage(async () => ({ shown: false, reason: "not a PNG" }));

  const result = await client.callTool({
    name: "show_image",
    arguments: { path: "/tmp/notes.txt" },
    _meta: { "claudecode/toolUseId": "toolu_img" },
  });

  assert.equal(result.isError, true);
  assert.deepEqual(result.content, [{ type: "text", text: "not a PNG" }]);
  await close();
});

test("ClaudeEngine: a show_image call with no tool-use id is refused before it reaches onShowImage", async () => {
  let called = false;
  const { client, close } = await openWithShowImage(async () => {
    called = true;
    return { shown: true };
  });

  const result = await client.callTool({ name: "show_image", arguments: { path: "/tmp/shot.png" } });

  assert.equal(called, false);
  assert.equal(result.isError, true);
  await close();
});

test("ClaudeEngine: a session opened without onShowImage offers no show_image tool", async () => {
  let capturedOptions: Options | undefined;
  const { query } = scriptedQuery([init()], {
    onOptions: (options) => {
      capturedOptions = options;
    },
  });
  const engine = new ClaudeEngine({ query, env: {} });
  const session = await engine.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  const it = session.events[Symbol.asyncIterator]();
  session.send("hello");
  await collect(it, (e) => e.type === "turn_started");

  assert.equal(capturedOptions?.mcpServers, undefined);
  await session.close();
});

// --- The PreCompact hook translates to "compacting" -------------------------

test("ClaudeEngine: an automatic PreCompact fires \"compacting\", a manual one does not", async () => {
  let capturedOptions: Options | undefined;
  const { query } = scriptedQuery([init(), compactBoundary(), result()], {
    onOptions: (options) => {
      capturedOptions = options;
    },
  });
  const engine = new ClaudeEngine({ query, env: {} });
  const session = await engine.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  const it = session.events[Symbol.asyncIterator]();
  session.send("/compact");
  await collect(it, (e) => e.type === "turn_started");

  const hookInput = { hook_event_name: "PreCompact", trigger: "auto" } as unknown as HookInput;
  await capturedOptions?.hooks?.PreCompact?.[0]?.hooks[0]?.(hookInput, undefined, {
    signal: new AbortController().signal,
  });

  const events = await collect(it, (e) => e.type === "turn_ended");
  assert.ok(events.some((e) => e.type === "compacting" && e.trigger === "auto"));
  await session.close();
});

// --- Resume, and Turns that can never run ----------------------------------

test("ClaudeEngine: open({ resume }) resumes that Conversation on the very first query", async () => {
  let capturedOptions: Options | undefined;
  const { query } = scriptedQuery([init("sdk-prev"), result()], {
    onOptions: (options) => {
      capturedOptions = options;
    },
  });
  const engine = new ClaudeEngine({ query, env: {} });
  const session = await engine.open({ projectDir: "/tmp/x", resume: "sdk-prev", onQuestion: noQuestionsExpected() });
  const it = session.events[Symbol.asyncIterator]();
  session.send("hello again");
  const events = await collect(it, (e) => e.type === "turn_ended");

  assert.equal(capturedOptions?.resume, "sdk-prev");
  const conversation = events.find((e) => e.type === "conversation") as Extract<EngineEvent, { type: "conversation" }>;
  assert.deepEqual(conversation, { type: "conversation", id: "sdk-prev", resumed: true });
  await session.close();
});

test("ClaudeEngine: a resume the CLI no longer has opens fresh instead of resuming it, and is reported as lost", async () => {
  let capturedOptions: Options | undefined;
  const { query } = scriptedQuery([init("sdk-fresh"), result()], {
    onOptions: (options) => {
      capturedOptions = options;
    },
  });
  const checked: [string, string][] = [];
  const engine = new ClaudeEngine({
    query,
    env: {},
    sessionExists: async (id, dir) => {
      checked.push([id, dir]);
      return false;
    },
  });
  const session = await engine.open({ projectDir: "/tmp/x", resume: "sdk-gone", onQuestion: noQuestionsExpected() });
  const it = session.events[Symbol.asyncIterator]();
  session.send("hello again");
  const events = await collect(it, (e) => e.type === "turn_ended");

  assert.deepEqual(checked, [["sdk-gone", "/tmp/x"]]);
  assert.equal(capturedOptions?.resume, undefined);
  const conversation = events.find((e) => e.type === "conversation") as Extract<EngineEvent, { type: "conversation" }>;
  assert.deepEqual(conversation, { type: "conversation", id: "sdk-fresh", resumed: false, lostPrevious: true });
  await session.close();
});

test("ClaudeEngine: a resume the CLI itself rejects fails that Turn, and the next Command opens fresh and reports it lost", async () => {
  const rejected = {
    ...result("error_during_execution"),
    errors: ["No conversation found with session ID: sdk-gone"],
  } as SDKMessage;
  const options: Options[] = [];
  const queries = [scriptedQuery([rejected]).query, scriptedQuery([init("sdk-fresh"), result()]).query];
  const query: (typeof queries)[number] = (args) => {
    options.push(args.options ?? {});
    return queries[options.length - 1](args);
  };
  const engine = new ClaudeEngine({ query, env: {} });
  const session = await engine.open({ projectDir: "/tmp/x", resume: "sdk-gone", onQuestion: noQuestionsExpected() });
  const it = session.events[Symbol.asyncIterator]();
  session.send("first");
  const first = await collect(it, (e) => e.type === "turn_ended");
  await new Promise((resolve) => setTimeout(resolve, 0));
  session.send("second");
  const second = await collect(it, (e) => e.type === "turn_ended");

  assert.equal((first.at(-1) as Extract<EngineEvent, { type: "turn_ended" }>).outcome, "error");
  assert.deepEqual(
    options.map((o) => o.resume),
    ["sdk-gone", undefined],
  );
  const conversation = second.find((e) => e.type === "conversation");
  assert.deepEqual(conversation, { type: "conversation", id: "sdk-fresh", resumed: false, lostPrevious: true });
  await session.close();
});

test("ClaudeEngine: a failed existence check still resumes, rather than discarding a Conversation that may be there", async () => {
  let capturedOptions: Options | undefined;
  const { query } = scriptedQuery([init("sdk-prev"), result()], {
    onOptions: (options) => {
      capturedOptions = options;
    },
  });
  const engine = new ClaudeEngine({
    query,
    env: {},
    sessionExists: async () => {
      throw new Error("EACCES");
    },
  });
  const session = await engine.open({ projectDir: "/tmp/x", resume: "sdk-prev", onQuestion: noQuestionsExpected() });
  const it = session.events[Symbol.asyncIterator]();
  session.send("hello again");
  await collect(it, (e) => e.type === "turn_ended");

  assert.equal(capturedOptions?.resume, "sdk-prev");
  await session.close();
});

test("ClaudeEngine: a Conversation id that changes mid-session is announced again, so it can be persisted", async () => {
  const query = reactiveQuery({
    subTurns: [
      [init("sdk-1"), assistantText("first"), result()],
      [init("sdk-2"), assistantText("second"), result()],
    ],
  });
  const engine = new ClaudeEngine({ query, env: {} });
  const session = await engine.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  const it = session.events[Symbol.asyncIterator]();
  session.send("first");
  const first = await collect(it, (e) => e.type === "turn_ended");
  session.send("second");
  const second = await collect(it, (e) => e.type === "turn_ended");

  const ids = [...first, ...second].filter((e) => e.type === "conversation").map((e) => (e as { id: string }).id);
  assert.deepEqual(ids, ["sdk-1", "sdk-2"]);
  await session.close();
});

function usageOf(events: EngineEvent[]): EngineUsage | undefined {
  return (events.find((e) => e.type === "turn_ended") as Extract<EngineEvent, { type: "turn_ended" }>).usage;
}

test("ClaudeEngine: a later Turn in the same query reports only what it added, not the query's running total", async () => {
  const query = reactiveQuery({
    subTurns: [
      [
        init(),
        result("success", {
          total_cost_usd: 1,
          modelUsage: {
            opus: { inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 1000, cacheCreationInputTokens: 200, costUSD: 1 },
          },
        }),
      ],
      [
        init(),
        result("success", {
          total_cost_usd: 1.75,
          modelUsage: {
            opus: { inputTokens: 130, outputTokens: 80, cacheReadInputTokens: 3000, cacheCreationInputTokens: 260, costUSD: 1.75 },
          },
        }),
      ],
    ],
  });
  const engine = new ClaudeEngine({ query, env: {} });
  const session = await engine.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  const it = session.events[Symbol.asyncIterator]();
  session.send("first");
  const first = await collect(it, (e) => e.type === "turn_ended");
  session.send("second");
  const second = await collect(it, (e) => e.type === "turn_ended");

  assert.deepEqual(usageOf(first), {
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 1000,
    cacheWriteTokens: 200,
    costUsd: 1,
  });
  assert.deepEqual(usageOf(second), {
    inputTokens: 30,
    outputTokens: 30,
    cacheReadTokens: 2000,
    cacheWriteTokens: 60,
    costUsd: 0.75,
  });
  await session.close();
});

test("ClaudeEngine: a Turn's Usage counts every model it called, subagents and compaction included", async () => {
  const { query } = scriptedQuery([
    init(),
    result("success", {
      total_cost_usd: 1.2,
      // The main loop's own figure, which leaves the subagent out.
      input_tokens: 100,
      output_tokens: 50,
      modelUsage: {
        opus: { inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 1000, cacheCreationInputTokens: 200, costUSD: 1 },
        haiku: { inputTokens: 40, outputTokens: 20, cacheReadInputTokens: 500, cacheCreationInputTokens: 0, costUSD: 0.2 },
      },
    }),
  ]);
  const engine = new ClaudeEngine({ query, env: {} });
  const session = await engine.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  const it = session.events[Symbol.asyncIterator]();
  session.send("first");
  const events = await collect(it, (e) => e.type === "turn_ended");

  assert.deepEqual(usageOf(events), {
    inputTokens: 140,
    outputTokens: 70,
    cacheReadTokens: 1500,
    cacheWriteTokens: 200,
    costUsd: 1.2,
  });
  await session.close();
});

test("ClaudeEngine: a running total that falls (a /clear restarts it) reports the whole new figure as the Turn's Usage", async () => {
  const query = reactiveQuery({
    subTurns: [
      [
        init(),
        result("success", {
          modelUsage: {
            opus: { inputTokens: 500, outputTokens: 400, cacheReadInputTokens: 9000, cacheCreationInputTokens: 800, costUSD: 5 },
          },
        }),
      ],
      [
        init(),
        result("success", {
          modelUsage: {
            opus: { inputTokens: 20, outputTokens: 30, cacheReadInputTokens: 600, cacheCreationInputTokens: 100, costUSD: 0.5 },
          },
        }),
      ],
    ],
  });
  const engine = new ClaudeEngine({ query, env: {} });
  const session = await engine.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  const it = session.events[Symbol.asyncIterator]();
  session.send("first");
  await collect(it, (e) => e.type === "turn_ended");
  session.send("/clear");
  const afterClear = await collect(it, (e) => e.type === "turn_ended");

  assert.deepEqual(usageOf(afterClear), {
    inputTokens: 20,
    outputTokens: 30,
    cacheReadTokens: 600,
    cacheWriteTokens: 100,
    costUsd: 0.5,
  });
  await session.close();
});

test("ClaudeEngine: a Turn that added nothing reports nothing, even when the models come back in another order", async () => {
  const a = { inputTokens: 10, outputTokens: 10, cacheReadInputTokens: 10, cacheCreationInputTokens: 10, costUSD: 0.1 };
  const b = { inputTokens: 20, outputTokens: 20, cacheReadInputTokens: 20, cacheCreationInputTokens: 20, costUSD: 0.2 };
  const c = { inputTokens: 30, outputTokens: 30, cacheReadInputTokens: 30, cacheCreationInputTokens: 30, costUSD: 0.3 };
  const query = reactiveQuery({
    subTurns: [
      // 0.1 + 0.2 + 0.3 sums to 0.6000000000000001 ...
      [init(), result("success", { modelUsage: { a, b, c } })],
      // ... but 0.3 + 0.2 + 0.1 to 0.6: a cost that "fell" with nothing restarted.
      [init(), result("success", { modelUsage: { c, b, a } })],
    ],
  });
  const engine = new ClaudeEngine({ query, env: {} });
  const session = await engine.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  const it = session.events[Symbol.asyncIterator]();
  session.send("first");
  await collect(it, (e) => e.type === "turn_ended");
  session.send("/context");
  const second = await collect(it, (e) => e.type === "turn_ended");

  assert.deepEqual(usageOf(second), {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
  });
  await session.close();
});

test("ClaudeEngine: a fresh query's first Turn reports its whole running total, whatever the last query reached", async () => {
  const firstQuery = scriptedQuery([
    init(),
    result("success", {
      modelUsage: {
        opus: { inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 1000, cacheCreationInputTokens: 200, costUSD: 1 },
      },
    }),
  ]).query;
  // Higher on every count than the first query reached, so only starting
  // again from zero -- not noticing a fall -- reports it whole.
  const secondQuery = scriptedQuery([
    init(),
    result("success", {
      modelUsage: {
        opus: { inputTokens: 300, outputTokens: 120, cacheReadInputTokens: 4000, cacheCreationInputTokens: 500, costUSD: 3 },
      },
    }),
  ]).query;
  let calls = 0;
  const query: typeof firstQuery = (args) => (calls++ === 0 ? firstQuery : secondQuery)(args);
  const engine = new ClaudeEngine({ query, env: {} });
  const session = await engine.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  const it = session.events[Symbol.asyncIterator]();
  session.send("first");
  await collect(it, (e) => e.type === "turn_ended");
  // The first query's generator returns a few microtasks after its result;
  // one macrotask later it has, so the next Command starts a query of its own.
  await new Promise((resolve) => setTimeout(resolve, 0));
  session.send("second");
  const second = await collect(it, (e) => e.type === "turn_ended");

  assert.equal(calls, 2, "the second Command started a query of its own");
  assert.deepEqual(usageOf(second), {
    inputTokens: 300,
    outputTokens: 120,
    cacheReadTokens: 4000,
    cacheWriteTokens: 500,
    costUsd: 3,
  });
  await session.close();
});

test("ClaudeEngine: a Command pushed into a query that then dies still gets its Turn, ended as an error", async () => {
  let releaseDeath: () => void = () => undefined;
  const deathGate = new Promise<void>((resolve) => {
    releaseDeath = resolve;
  });
  const marker = { type: "rate_limit_event" } as unknown as Parameters<typeof scriptedQuery>[0][number];
  const { query } = scriptedQuery([init(), result(), marker], {
    onYield: async (message) => {
      if (message !== marker) return;
      await deathGate;
      throw new Error("subprocess exited");
    },
  });
  const engine = new ClaudeEngine({ query, env: {} });
  const session = await engine.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  const it = session.events[Symbol.asyncIterator]();
  session.send("first");
  await collect(it, (e) => e.type === "turn_ended");

  // The query is still open (a Background task could be keeping it alive), so
  // this is pushed into it -- and then the subprocess dies before reading it.
  session.send("second");
  releaseDeath();
  const events = await collect(it, (e) => e.type === "turn_ended");

  const started = events.filter((e) => e.type === "turn_started");
  assert.deepEqual(started, [{ type: "turn_started", cause: "command" }]);
  const ended = events.find((e) => e.type === "turn_ended") as Extract<EngineEvent, { type: "turn_ended" }>;
  assert.equal(ended.outcome, "error");
  assert.deepEqual(ended.errors, ["subprocess exited"]);
  await session.close();
});

test("ClaudeEngine: a query dying between Turns, with nothing queued, starts no Turn of its own", async () => {
  const marker = { type: "rate_limit_event" } as unknown as Parameters<typeof scriptedQuery>[0][number];
  const { query } = scriptedQuery([init(), result(), marker], {
    onYield: async (message) => {
      if (message === marker) throw new Error("subprocess exited");
    },
  });
  const engine = new ClaudeEngine({ query, env: {} });
  const session = await engine.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  const it = session.events[Symbol.asyncIterator]();
  session.send("first");
  await collect(it, (e) => e.type === "turn_ended");
  await new Promise((resolve) => setTimeout(resolve, 50));
  void session.close();

  const rest: EngineEvent[] = [];
  for (;;) {
    const next = await it.next();
    if (next.done) break;
    rest.push(next.value);
  }
  assert.deepEqual(rest, [], "the old Turn already reported its outcome; nothing was waiting on another");
});

test("ClaudeEngine: nothing the SDK yields after a Stop is reported, even if its generator keeps going", async () => {
  // Observed in production: a Stop mid-Turn can leave the SDK's generator
  // yielding further messages against an already-torn-down transport instead
  // of ending cleanly. Consuming them forever left the Turn never ending.
  let stop: () => void = () => undefined;
  const { query } = scriptedQuery(
    [init(), assistantText("before"), assistantText("should not appear"), result("error_during_execution")],
    {
      onYield: async (message) => {
        if (JSON.stringify(message).includes("should not appear")) stop();
      },
    },
  );
  const engine = new ClaudeEngine({ query, env: {} });
  const session = await engine.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  stop = () => session.stop();
  const it = session.events[Symbol.asyncIterator]();
  session.send("first");
  const events = await collect(it, (e) => e.type === "turn_ended");

  assert.ok(!events.some((e) => e.type === "assistant_text" && e.text === "should not appear"));
  assert.equal((events.at(-1) as Extract<EngineEvent, { type: "turn_ended" }>).outcome, "stopped");
  await session.close();
});

// --- The two Steer orderings the real SDK produces, beyond result-then-init --

function turnBoundaries(events: EngineEvent[]): string[] {
  return events
    .filter((e) => e.type === "turn_started" || e.type === "turn_ended")
    .map((e) => (e.type === "turn_started" ? `started:${e.cause}` : `ended:${e.outcome}`));
}

test("ClaudeEngine: a Steer confirmed by a fresh init before the truncated Turn reports anything still ends that Turn first", async () => {
  const query = reactiveQuery({
    subTurns: [
      [init(), assistantText("working")],
      [init("sdk-2"), assistantText("corrected"), result()],
    ],
  });
  const engine = new ClaudeEngine({ query, env: {} });
  const session = await engine.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  const it = session.events[Symbol.asyncIterator]();
  session.send("first");
  await collect(it, (e) => e.type === "turn_started");
  session.steer("a correction");
  const events = await collect(it, (e) => e.type === "turn_ended" && e.usage !== undefined);

  assert.deepEqual(turnBoundaries(events), ["ended:success", "started:steer", "ended:success"]);
  await session.close();
});

test("ClaudeEngine: a Local command Steered in and answered inside the running Turn still gets a Turn of its own", async () => {
  // The CLI answers a Local command itself: no fresh init ever confirms it,
  // just its own output inside whatever Turn is running. Without a Turn of
  // its own, whoever Steered it would wait on one forever.
  const localOutput = {
    type: "system",
    subtype: "local_command_output",
    content: "Compacted the conversation.",
  } as unknown as Parameters<typeof scriptedQuery>[0][number];
  const query = reactiveQuery({
    subTurns: [
      [init(), assistantText("working")],
      [localOutput, compactBoundary(), result()],
    ],
    hangAfterLast: true,
  });
  const engine = new ClaudeEngine({ query, env: {} });
  const session = await engine.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  const it = session.events[Symbol.asyncIterator]();
  session.send("first");
  await collect(it, (e) => e.type === "turn_started");
  session.steer("/compact");
  const events = await collect(it, (e) => e.type === "turn_ended" && e.usage !== undefined);

  assert.deepEqual(turnBoundaries(events), ["ended:success", "started:steer", "ended:success"]);
  assert.ok(
    events.findIndex((e) => e.type === "turn_started") < events.findIndex((e) => e.type === "status"),
    "the Local command's output belongs to the Steer's Turn",
  );
  await session.close();
});

test("ClaudeEngine: a Steer pending when the query ends cleanly still gets its Turn, ended without an error", async () => {
  const { query } = scriptedQuery([init(), assistantText("working"), result()], {
    onYield: async (message) => {
      if (message.type === "result") steerNow();
    },
  });
  let steerNow: () => void = () => undefined;
  const engine = new ClaudeEngine({ query, env: {} });
  const session = await engine.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  steerNow = () => session.steer("a correction");
  const it = session.events[Symbol.asyncIterator]();
  session.send("first");
  let ended = 0;
  const events = await collect(it, (e) => e.type === "turn_ended" && ++ended === 2);

  assert.deepEqual(turnBoundaries(events), ["started:command", "ended:success", "started:steer", "ended:success"]);
  await session.close();
});

// --- The menu ---------------------------------------------------------------

const probedMenu = {
  skills: [{ name: "probed-skill", description: "from the startup probe", argumentHint: "" }],
  localCommands: [{ name: "compact", description: "compact the conversation", argumentHint: "" }],
};

test("ClaudeEngine: the menu is published at open, before any Turn runs", async () => {
  const probedDirs: string[] = [];
  const engine = new ClaudeEngine({
    query: scriptedQuery([]).query,
    env: {},
    probeMenu: async (projectDir) => {
      probedDirs.push(projectDir);
      return probedMenu;
    },
  });
  const session = await engine.open({ projectDir: "/tmp/probe", onQuestion: noQuestionsExpected() });
  const [menu] = await collect(session.events[Symbol.asyncIterator](), (e) => e.type === "menu");

  assert.deepEqual(menu, { type: "menu", ...probedMenu });
  assert.deepEqual(probedDirs, ["/tmp/probe"]);
  await session.close();
});

test("ClaudeEngine: the menu is refreshed after a Turn's init, and a slower startup probe never overwrites it", async () => {
  let finishProbe: (menu: typeof probedMenu) => void = () => undefined;
  const { query } = scriptedQuery([initWithSkills(["fresh-skill"]), result()], {
    commands: [{ name: "fresh-skill", description: "installed (project)", argumentHint: "" }],
  });
  const engine = new ClaudeEngine({
    query,
    env: {},
    probeMenu: () => new Promise((resolve) => (finishProbe = resolve)),
  });
  const session = await engine.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  const it = session.events[Symbol.asyncIterator]();
  session.send("hello");
  const [menu] = (await collect(it, (e) => e.type === "menu")).filter((e) => e.type === "menu");
  assert.deepEqual(menu, {
    type: "menu",
    skills: [{ name: "fresh-skill", description: "installed", argumentHint: "" }],
    localCommands: [],
  });

  finishProbe(probedMenu);
  await session.close();
  const rest: EngineEvent[] = [];
  for (let next = await it.next(); !next.done; next = await it.next()) rest.push(next.value);
  assert.ok(!rest.some((e) => e.type === "menu"), `a stale menu was published: ${JSON.stringify(rest)}`);
});

async function optionsOfProbesAndOneTurn(provider: ClaudeProviderConfig): Promise<Options[]> {
  const seen: Options[] = [];
  const { query } = scriptedQuery([initWithSkills([]), result()], { onOptions: (options) => seen.push(options) });
  const session = await createClaudeEngine(provider, query).open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  const it = session.events[Symbol.asyncIterator]();
  session.send("hello");
  await collect(it, (e) => e.type === "turn_ended");
  await session.close();
  return seen;
}

test("createClaudeEngine: a configured Claude executable runs both startup probes and every Turn", async () => {
  const seen = await optionsOfProbesAndOneTurn({ type: "anthropic", claudeExecutable: "/opt/claude/bin/claude" });

  assert.equal(seen.filter((o) => o.systemPrompt === undefined).length, 2, "both startup probes ran");
  assert.equal(seen.filter((o) => o.systemPrompt !== undefined).length, 1, "the Turn ran");
  for (const options of seen) assert.equal(options.pathToClaudeCodeExecutable, "/opt/claude/bin/claude");
});

test("createClaudeEngine: without a Claude executable, no query names one", async () => {
  const seen = await optionsOfProbesAndOneTurn({ type: "anthropic" });

  assert.equal(seen.length, 3);
  for (const options of seen) assert.equal("pathToClaudeCodeExecutable" in options, false);
});

test("ClaudeEngine: a startup probe that fails leaves the menu for the first Turn to fill", async () => {
  const engine = new ClaudeEngine({
    query: scriptedQuery([]).query,
    env: {},
    probeMenu: async () => {
      throw new Error("no CLI");
    },
  });
  const session = await engine.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  await session.close();
  const events: EngineEvent[] = [];
  for await (const e of session.events) events.push(e);
  assert.deepEqual(events, []);
});

/** Like {@link openWithShowImage}, for `archive_file` and `onArchiveFile`. */
async function openWithArchiveFile(
  onArchiveFile: (file: EngineFile, signal: AbortSignal) => Promise<ArchiveFileOutcome>,
): Promise<{ client: Client; close(): Promise<void> }> {
  let capturedOptions: Options | undefined;
  const { query } = scriptedQuery([init()], {
    onOptions: (options) => {
      capturedOptions = options;
    },
  });
  const engine = new ClaudeEngine({ query, env: {} });
  const session = await engine.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected(), onArchiveFile });
  const it = session.events[Symbol.asyncIterator]();
  session.send("archive it");
  await collect(it, (e) => e.type === "turn_started");

  const client = await connectToConnectorToolsServer(capturedOptions);
  return {
    client,
    async close() {
      await client.close();
      await session.close();
    },
  };
}

test("ClaudeEngine: archive_file is registered, and a call reaches onArchiveFile with its tool-use id", async () => {
  let received: EngineFile | undefined;
  const { client, close } = await openWithArchiveFile(async (file) => {
    received = file;
    return { archived: true, filename: "app.exe", byteLength: 48_234_496 };
  });

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name), ["archive_file"]);

  const result = await client.callTool({
    name: "archive_file",
    arguments: { path: "dist/app.exe" },
    _meta: { "claudecode/toolUseId": "toolu_file" },
  });

  assert.deepEqual(received, { toolUseId: "toolu_file", path: "dist/app.exe" });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.content, [
    { type: "text", text: "Archived app.exe (46.0 MB); the human can download it from their transcript." },
  ]);
  await close();
});

test("ClaudeEngine: an archive_file that fails comes back to the Engine as an error carrying the reason", async () => {
  const { client, close } = await openWithArchiveFile(async () => ({ archived: false, reason: "no file there" }));

  const result = await client.callTool({
    name: "archive_file",
    arguments: { path: "dist/app.exe" },
    _meta: { "claudecode/toolUseId": "toolu_file" },
  });

  assert.equal(result.isError, true);
  assert.deepEqual(result.content, [{ type: "text", text: "no file there" }]);
  await close();
});

async function openWithDispatchTools(callbacks: {
  onListSiblings?: (signal: AbortSignal) => Promise<ListSiblingsOutcome>;
  onSendDispatch?: (dispatch: EngineDispatch, signal: AbortSignal) => Promise<SendDispatchOutcome>;
}): Promise<{ client: Client; close(): Promise<void> }> {
  let capturedOptions: Options | undefined;
  const { query } = scriptedQuery([init()], {
    onOptions: (options) => {
      capturedOptions = options;
    },
  });
  const engine = new ClaudeEngine({ query, env: {} });
  const session = await engine.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected(), ...callbacks });
  const it = session.events[Symbol.asyncIterator]();
  session.send("hand it over");
  await collect(it, (e) => e.type === "turn_started");

  const client = await connectToConnectorToolsServer(capturedOptions);
  return {
    client,
    async close() {
      await client.close();
      await session.close();
    },
  };
}

const textOf = (result: object): string => ((result as { content: unknown }).content as { text: string }[])[0].text;

test("ClaudeEngine: list_siblings and send_dispatch are offered when the session can reach siblings", async () => {
  const { client, close } = await openWithDispatchTools({
    onListSiblings: async () => ({ siblings: [] }),
    onSendDispatch: async () => ({ sent: true }),
  });

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["list_siblings", "send_dispatch"]);
  await close();
});

test("ClaudeEngine: list_siblings returns each sibling's id, project directory, Engine and name", async () => {
  const { client, close } = await openWithDispatchTools({
    onListSiblings: async () => ({
      siblings: [{ sessionId: "s2", projectDir: "/work/connector", engine: "pi", name: "connector" }],
    }),
  });

  const result = await client.callTool({ name: "list_siblings", arguments: {} });

  assert.equal(result.isError, undefined);
  assert.deepEqual(JSON.parse(textOf(result)), {
    siblings: [{ session_id: "s2", project_dir: "/work/connector", engine: "pi", name: "connector" }],
  });
  await close();
});

test("ClaudeEngine: list_siblings says so when no sibling can be reached", async () => {
  const { client, close } = await openWithDispatchTools({ onListSiblings: async () => ({ siblings: [] }) });

  const result = await client.callTool({ name: "list_siblings", arguments: {} });

  assert.equal(result.isError, undefined);
  assert.match(textOf(result), /no other sessions/i);
  await close();
});

test("ClaudeEngine: a list_siblings that fails comes back as an error carrying the reason", async () => {
  const { client, close } = await openWithDispatchTools({
    onListSiblings: async () => ({ reason: "the relay is unreachable" }),
  });

  const result = await client.callTool({ name: "list_siblings", arguments: {} });

  assert.equal(result.isError, true);
  assert.deepEqual(result.content, [{ type: "text", text: "the relay is unreachable" }]);
  await close();
});

test("ClaudeEngine: send_dispatch reaches onSendDispatch with its target and text, and reports the Dispatch held", async () => {
  let received: EngineDispatch | undefined;
  const { client, close } = await openWithDispatchTools({
    onSendDispatch: async (dispatch) => {
      received = dispatch;
      return { sent: true };
    },
  });

  const result = await client.callTool({ name: "send_dispatch", arguments: { to: "s2", text: "run the migration" } });

  assert.deepEqual(received, { to: "s2", text: "run the migration" });
  assert.equal(result.isError, undefined);
  assert.match(textOf(result), /held/i);
  assert.match(textOf(result), /no reply/i);
  await close();
});

test("ClaudeEngine: a refused send_dispatch comes back as an error carrying the reason", async () => {
  const { client, close } = await openWithDispatchTools({
    onSendDispatch: async () => ({ sent: false, reason: "that session has ended" }),
  });

  const result = await client.callTool({ name: "send_dispatch", arguments: { to: "s2", text: "x" } });

  assert.equal(result.isError, true);
  assert.deepEqual(result.content, [{ type: "text", text: "that session has ended" }]);
  await close();
});

test("ClaudeEngine: a callback that throws still returns an error result to the Engine", async () => {
  const { client, close } = await openWithDispatchTools({
    onSendDispatch: async () => {
      throw new Error("socket hang up");
    },
  });

  const result = await client.callTool({ name: "send_dispatch", arguments: { to: "s2", text: "x" } });

  assert.equal(result.isError, true);
  assert.match(textOf(result), /socket hang up/);
  await close();
});
