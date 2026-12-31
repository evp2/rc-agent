import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { CopilotHarness } from "../src/harness/copilot/adapter.ts";
import type { CopilotCommand, CopilotSessionOptions } from "../src/harness/copilot/runtime.ts";
import type { ConnectorToolResult } from "../src/harness/fakeHarness.ts";
import {
  backgroundComplete,
  harnessOn,
  event,
  FakeCopilotRuntime,
  type FakeSessionScript,
  hangsUntilAborted,
  NOWHERE,
  recordedTasks,
  simpleTurn,
} from "./copilotDoubles.ts";
import { connectorToolHooks, memoryToolHooks } from "./connectorToolHooks.ts";
import { QUESTION_CALL, UNREACHABLE_SERVER, type HarnessGuaranteeRig } from "./harnessGuaranteeSuite.ts";

export const copilotRig: HarnessGuaranteeRig = {
  makeSimpleHarness: () => harnessOn(new FakeCopilotRuntime({ onSend: (s) => s.emit(simpleTurn()) })),

  makeErroringHarness: () =>
    harnessOn(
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

  makeHangingHarness: () => harnessOn(new FakeCopilotRuntime(hangsUntilAborted)),

  makeQueueingHarness: () =>
    harnessOn(new FakeCopilotRuntime({ onSend: (s, _p, i) => s.emit(simpleTurn(i === 0 ? "first" : "second")) })),

  // The first Command's Turn runs until interrupted; the Steer waits in
  // Copilot's queue, and the interrupt runs it in the Turn's place.
  makeSteerableHarness: () =>
    harnessOn(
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
  makeBackgroundTaskHarness: () =>
    harnessOn(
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

  makeWakingBackgroundTaskHarness: () => {
    const { turn, wakeUp } = backgroundComplete();
    return harnessOn(
      new FakeCopilotRuntime({
        onSend: (s) => {
          s.tasks = recordedTasks();
          s.emit(turn);
          setTimeout(() => s.emit(wakeUp), 20);
        },
      }),
    );
  },

  makeContextPercentageHarness: () => ({
    harness: harnessOn(new FakeCopilotRuntime({ onSend: (s) => s.emit(turnReading(10_102, 128_000)) })),
    percentage: 8,
  }),

  // `postCompactionTokens` leaves out the system prompt and tools, so it is no reading of the whole context.
  makeCompactingHarness: () => ({
    harness: harnessOn(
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

  makeLocalCommandHarness: () => ({
    harness: harnessOn(
      new CommandRuntime([{ name: "usage", description: "Display session usage metrics", kind: "builtin" }], {
        onSend: (s) => s.emit(simpleTurn("a reply")),
        onInvoke: async () => ({ kind: "text", text: "Session Usage" }),
      }),
    ),
    command: "usage",
  }),

  makeQuestionHarness: () => {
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
    return { harness: harnessOn(runtime), answerText: () => answer };
  },

  ...connectorToolHooks(toolCallingHarness),

  makePromptHarness: () => {
    const runtime = new FakeCopilotRuntime({ onSend: (s) => s.emit(simpleTurn()) });
    return { harness: harnessOn(runtime), promptText: () => runtime.sessions[0]?.sent[0] };
  },

  ...memoryToolHooks(toolCallingHarness),

  makeStartupTextHarness: () => {
    const runtime = new FakeCopilotRuntime({ onSend: (s) => s.emit(simpleTurn()) });
    return {
      harness: harnessOn(runtime),
      startupText: () => {
        const message = runtime.sessions[0]?.options.systemMessage;
        return message && message.mode !== "replace" ? message.content : undefined;
      },
    };
  },

  makeRefusingHarness: (folder) => {
    const path = join(folder, "bare");
    mkdirSync(path);
    writeFileSync(join(path, "SKILL.md"), "No frontmatter.\n");
    return { harness: harnessOn(new FakeCopilotRuntime()), refused: { skills: [{ name: "bare", path }] }, item: "Skill 'bare'" };
  },

  makeUnreachableServerHarness: () => {
    const runtime = new FakeCopilotRuntime({ onSend: (s) => s.emit(simpleTurn()) });
    runtime.unavailable = { [UNREACHABLE_SERVER]: "refused" };
    return harnessOn(runtime);
  },

  makeUndeclaredHarness: () => {
    const runtime = new FakeCopilotRuntime({ onSend: (s) => s.emit(simpleTurn()) });
    let env: NodeJS.ProcessEnv | undefined;
    const startRuntime = async (given: NodeJS.ProcessEnv) => {
      env = given;
      return runtime;
    };
    return {
      harness: new CopilotHarness({ startRuntime, model: "auto", ...NOWHERE }),
      given: () => ({ env, names: Object.keys(runtime.session.options).sort() }),
      undeclared: { env: NOWHERE.env, names: ["model", "onPermissionRequest", "onUserInputRequest", "workingDirectory"] },
    };
  },
};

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
function toolCallingHarness(
  toolName: string,
  toolUseId: string,
  args: Record<string, unknown>,
): { harness: CopilotHarness; toolResult(): ConnectorToolResult | undefined } {
  let seen: ConnectorToolResult | undefined;
  const harness = harnessOn(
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
  return { harness, toolResult: () => seen };
}
