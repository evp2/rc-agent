import { type FauxResponseStep, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";

import type { ConnectorToolResult } from "../src/engine/fakeEngine.ts";
import type { Engine } from "../src/engine/types.ts";
import { connectorToolHooks, memoryToolHooks } from "./connectorToolHooks.ts";
import { QUESTION_CALL, type EngineGuaranteeHarness } from "./engineGuaranteeSuite.ts";
import { callingTools, piEngineOn, startingShell, untilAborted } from "./piDoubles.ts";

export const piHarness: EngineGuaranteeHarness = {
  makeSimpleEngine: () => piEngineOn([fauxAssistantMessage("hi")]).engine,
  makeErroringEngine: () =>
    piEngineOn([fauxAssistantMessage("", { stopReason: "error", errorMessage: "model call failed" })]).engine,
  makeHangingEngine: () => piEngineOn([untilAborted]).engine,
  makeQueueingEngine: () => piEngineOn([fauxAssistantMessage("first"), fauxAssistantMessage("second")]).engine,
  makeSteerableEngine: () => {
    let steered!: () => void;
    const steer = new Promise<void>((resolve) => (steered = resolve));
    const { engine } = piEngineOn([
      async () => {
        await steer;
        return fauxAssistantMessage(fauxToolCall("bash", { command: "true" }), { stopReason: "toolUse" });
      },
      fauxAssistantMessage("corrected"),
    ]);
    return releasedBySteer(engine, steered);
  },
  killsBackgroundTasks: true,
  makeBackgroundTaskEngine: () => piEngineOn([startingShell("sleep 30"), untilAborted]).engine,
  makeWakingBackgroundTaskEngine: () =>
    piEngineOn([startingShell("sleep 0.3"), fauxAssistantMessage("started it"), fauxAssistantMessage("it finished")])
      .engine,
  makeContextPercentageEngine: () => ({
    engine: piEngineOn([fauxAssistantMessage("hi")], { model: { contextWindow: 40_000 }, contextTokens: [10_120] }).engine,
    percentage: 25,
  }),
  // Pi keeps the last 20,000 tokens, so without a longer first reply it would have nothing to compact.
  makeCompactingEngine: () => ({
    engine: piEngineOn(
      [
        fauxAssistantMessage("word ".repeat(20_000)),
        fauxAssistantMessage(fauxToolCall("bash", { command: "true" }), { stopReason: "toolUse" }),
        fauxAssistantMessage("## Goal\nsaid hello"),
        fauxAssistantMessage("done"),
      ],
      { model: { contextWindow: 40_000 }, contextTokens: [20_000, 32_000, 500, 4_720] },
    ).engine,
    prompts: ["hello", "run something"],
    compacted: undefined,
    ended: 12,
  }),
  makeLocalCommandEngine: () => ({ engine: piEngineOn([fauxAssistantMessage("a reply")]).engine, command: "session" }),
  makeQuestionEngine: () => {
    const { toolUseId: id, questions } = QUESTION_CALL;
    const model = callingTools([{ name: "ask_user_question", args: { questions }, id }]);
    return { engine: piEngineOn(model.steps).engine, answerText: () => model.results().get(id)?.text };
  },
  ...connectorToolHooks(toolCallingEngine),
  makePromptEngine: () => {
    let prompt: string | undefined;
    const step: FauxResponseStep = (context) => {
      const user = context.messages.findLast((m) => m.role === "user");
      prompt = typeof user?.content === "string" ? user.content : user?.content.map((c) => (c.type === "text" ? c.text : "")).join("");
      return fauxAssistantMessage("hi");
    };
    return { engine: piEngineOn([step]).engine, promptText: () => prompt };
  },
  ...memoryToolHooks(toolCallingEngine),
  makeStartupTextEngine: () => {
    let prompt: string | undefined;
    const step: FauxResponseStep = (context) => {
      prompt = JSON.stringify(context.messages.filter((m) => m.role === "system")).replaceAll("\\n", "\n");
      return fauxAssistantMessage("hi");
    };
    return { engine: piEngineOn([step]).engine, startupText: () => prompt };
  },
};

function toolCallingEngine(
  name: string,
  toolUseId: string,
  args: Record<string, string>,
): { engine: Engine; toolResult(): ConnectorToolResult | undefined } {
  const model = callingTools([{ name, args, id: toolUseId }]);
  return { engine: piEngineOn(model.steps).engine, toolResult: () => model.results().get(toolUseId) };
}

function releasedBySteer(engine: Engine, hook: () => void): Engine {
  return {
    kind: engine.kind,
    capabilities: engine.capabilities,
    verify: () => engine.verify(),
    open: async (options) => {
      const session = await engine.open(options);
      return {
        events: session.events,
        send: (text) => session.send(text),
        steer: (text) => {
          session.steer(text);
          hook();
        },
        stop: () => session.stop(),
        killTask: (id) => session.killTask(id),
        close: () => session.close(),
      };
    },
  };
}
