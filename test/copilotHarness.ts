import type { CopilotEngine } from "../src/engine/copilot/adapter.ts";
import type { CopilotCommand, CopilotSessionOptions } from "../src/engine/copilot/runtime.ts";
import {
  backgroundComplete,
  engineOn,
  event,
  FakeCopilotRuntime,
  type FakeSessionScript,
  hangsUntilAborted,
  recordedTasks,
  simpleTurn,
} from "./copilotDoubles.ts";
import {
  ARCHIVE_FILE_CALL,
  FORGET_CALL,
  LIST_SIBLINGS_CALL,
  QUESTION_CALL,
  REMEMBER_CALL,
  SEND_DISPATCH_CALL,
  SHOW_IMAGE_CALL,
  type ConnectorToolResult,
  type EngineGuaranteeHarness,
} from "./engineGuaranteeSuite.ts";

export const copilotHarness: EngineGuaranteeHarness = {
  makeSimpleEngine: () => engineOn(new FakeCopilotRuntime({ onSend: (s) => s.emit(simpleTurn()) })),

  makeErroringEngine: () =>
    engineOn(
      new FakeCopilotRuntime({
        onSend: (s) =>
          s.emit([
            event("user.message", { content: "go", delivery: "idle" }),
            event("assistant.turn_start", { turnId: "0" }),
            event("session.error", { errorType: "model", message: "model call failed" }),
            event("assistant.idle", {}),
          ]),
      }),
    ),

  makeHangingEngine: () => engineOn(new FakeCopilotRuntime(hangsUntilAborted)),

  makeQueueingEngine: () =>
    engineOn(new FakeCopilotRuntime({ onSend: (s, _p, i) => s.emit(simpleTurn(i === 0 ? "first" : "second")) })),

  // The first Command's Turn runs until interrupted; the Steer waits in
  // Copilot's queue, and the interrupt runs it in the Turn's place.
  makeSteerableEngine: () =>
    engineOn(
      new FakeCopilotRuntime({
        onSend: (s, p, i) => i === 0 && hangsUntilAborted.onSend!(s, p, i),
        onInterrupt: (s) => {
          s.emit([
            event("abort", { reason: "user_abort" }),
            event("user.message", { content: "a correction", delivery: "queued" }),
            ...simpleTurn("corrected").slice(1),
          ]);
        },
      }),
    ),

  killsBackgroundTasks: true,
  makeBackgroundTaskEngine: () =>
    engineOn(
      new FakeCopilotRuntime({
        ...hangsUntilAborted,
        onSend: (s) => {
          s.tasks = [
            { id: "bg-1", type: "shell", status: "running", attachmentMode: "detached", description: "dev server" },
          ];
          s.emit([
            event("user.message", { content: "go", delivery: "idle" }),
            event("assistant.turn_start", { turnId: "0" }),
            event("session.background_tasks_changed", {}),
          ]);
        },
      }),
    ),

  makeWakingBackgroundTaskEngine: () => {
    const { turn, wakeUp } = backgroundComplete();
    return engineOn(
      new FakeCopilotRuntime({
        onSend: (s) => {
          s.tasks = recordedTasks();
          s.emit(turn);
          setTimeout(() => s.emit(wakeUp), 20);
        },
      }),
    );
  },

  makeContextPercentageEngine: () => ({
    engine: engineOn(new FakeCopilotRuntime({ onSend: (s) => s.emit(turnReading(10_102, 128_000)) })),
    percentage: 8,
  }),

  // Copilot's `compaction_complete` counts the conversation alone, so there
  // is no reading of the whole context until the `usage_info` after it.
  makeCompactingEngine: () => ({
    engine: engineOn(
      new CommandRuntime([{ name: "compact", description: "Summarize conversation history", kind: "builtin" }], {
        onSend: (s) => s.emit(turnReading(102_400, 128_000)),
        onInvoke: async (s) => {
          s.emit([
            event("session.compaction_start", { trigger: "manual", currentTokens: 102_400 }),
            event("session.compaction_complete", { success: true, preCompactionTokens: 96_000, postCompactionTokens: 306 }),
            event("session.usage_info", { tokenLimit: 128_000, currentTokens: 14_800 }),
          ]);
          await new Promise((resolve) => setTimeout(resolve, 5));
          return { kind: "text", text: "Compacted conversation history." };
        },
      }),
    ),
    prompts: ["hello", "/compact"],
    compacted: undefined,
    ended: 12,
  }),

  makeLocalCommandEngine: () => ({
    engine: engineOn(
      new CommandRuntime([{ name: "usage", description: "Display session usage metrics", kind: "builtin" }], {
        onSend: (s) => s.emit(simpleTurn("a reply")),
        onInvoke: async () => ({ kind: "text", text: "Session Usage" }),
      }),
    ),
    command: "usage",
  }),

  makeQuestionEngine: () => {
    const { toolUseId, questions } = QUESTION_CALL;
    const [{ question, options }] = questions;
    const choices = options.map((o) => o.label);
    let answer: string | undefined;
    const runtime = new FakeCopilotRuntime({
      ...hangsUntilAborted,
      onSend: (s) => {
        s.emit([
          event("user.message", { content: "go", delivery: "idle" }),
          event("assistant.turn_start", { turnId: "0" }),
          event("tool.execution_start", { toolCallId: toolUseId, toolName: "ask_user", arguments: { question, choices } }),
        ]);
        setImmediate(async () => {
          const reply = await s.ask({ question, choices, allowFreeform: true }).catch(() => undefined);
          if (!reply) return;
          answer = reply.answer;
          s.emit([
            event("tool.execution_complete", { toolCallId: toolUseId, success: true, result: { content: answer } }),
            ...simpleTurn("done").slice(2),
          ]);
        });
      },
    });
    return { engine: engineOn(runtime), answerText: () => answer };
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
    const runtime = new FakeCopilotRuntime({ onSend: (s) => s.emit(simpleTurn()) });
    return { engine: engineOn(runtime), promptText: () => runtime.sessions[0]?.sent[0] };
  },

  makeRememberEngine: () => {
    const { toolUseId, scope, name, description, content } = REMEMBER_CALL;
    return toolCallingEngine("remember", toolUseId, { scope, name, description, content });
  },

  makeForgetEngine: () => {
    const { toolUseId, scope, name } = FORGET_CALL;
    return toolCallingEngine("forget", toolUseId, { scope, name });
  },

  makeStartupTextEngine: () => {
    const runtime = new FakeCopilotRuntime({ onSend: (s) => s.emit(simpleTurn()) });
    return {
      engine: engineOn(runtime),
      startupText: () => {
        const message = runtime.sessions[0]?.options.systemMessage;
        return message && message.mode !== "replace" ? message.content : undefined;
      },
    };
  },
};

/** Lists `commands` from the start of a session, as Copilot does. */
class CommandRuntime extends FakeCopilotRuntime {
  constructor(
    private readonly commands: CopilotCommand[],
    script: FakeSessionScript,
  ) {
    super(script);
  }

  override async createSession(options: CopilotSessionOptions) {
    const session = await super.createSession(options);
    session.commands = this.commands;
    return session;
  }
}

function turnReading(currentTokens: number, tokenLimit: number) {
  return simpleTurn().map((e) =>
    e.type === "session.usage_info" ? event("session.usage_info", { currentTokens, tokenLimit }) : e,
  );
}

/**
 * Copilot starts the call, the SDK runs the registered handler, and only
 * once it has replied does the call complete and the Turn go on.
 */
function toolCallingEngine(
  toolName: string,
  toolUseId: string,
  args: Record<string, unknown>,
): { engine: CopilotEngine; toolResult(): ConnectorToolResult | undefined } {
  let seen: ConnectorToolResult | undefined;
  const engine = engineOn(
    new FakeCopilotRuntime({
      onSend: async (s) => {
        s.emit([
          event("user.message", { content: "go", delivery: "idle" }),
          event("assistant.turn_start", { turnId: "0" }),
          event("tool.execution_start", { toolCallId: toolUseId, toolName, arguments: args }),
        ]);
        const reply = await s.callTool(toolName, args, toolUseId);
        seen =
          "error" in reply
            ? { text: reply.error, isError: true }
            : typeof reply.result === "string"
              ? { text: reply.result, isError: false }
              : { text: reply.result.textResultForLlm, isError: reply.result.resultType !== "success" };
        s.emit([
          event("tool.execution_complete", { toolCallId: toolUseId, success: !seen.isError, result: { content: seen.text } }),
          ...simpleTurn("done").slice(2),
        ]);
      },
    }),
  );
  return { engine, toolResult: () => seen };
}
