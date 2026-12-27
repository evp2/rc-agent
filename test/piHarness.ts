import { type FauxResponseStep, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";

import type { Engine } from "../src/engine/types.ts";
import {
  ARCHIVE_FILE_CALL,
  FORGET_CALL,
  LIST_SIBLINGS_CALL,
  QUESTION_CALL,
  REMEMBER_CALL,
  SEND_DISPATCH_CALL,
  SHOW_IMAGE_CALL,
  type EngineGuaranteeHarness,
} from "./engineGuaranteeSuite.ts";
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
  // The first reply is longer than the 20,000 tokens Pi always keeps, and the
  // second Turn's first call is past Pi's limit, so Pi compacts before the next.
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
  makeShowImageEngine: () => {
    const { toolUseId: id, path, caption } = SHOW_IMAGE_CALL;
    const model = callingTools([{ name: "show_image", args: { path, caption: caption! }, id }]);
    return { engine: piEngineOn(model.steps).engine, toolResult: () => model.results().get(id) };
  },
  makeListSiblingsEngine: () => {
    const model = callingTools([{ name: "list_siblings", args: {}, id: LIST_SIBLINGS_CALL.toolUseId }]);
    return { engine: piEngineOn(model.steps).engine, toolResult: () => model.results().get(LIST_SIBLINGS_CALL.toolUseId) };
  },
  makeSendDispatchEngine: () => {
    const { toolUseId: id, to, text } = SEND_DISPATCH_CALL;
    const model = callingTools([{ name: "send_dispatch", args: { to, text }, id }]);
    return { engine: piEngineOn(model.steps).engine, toolResult: () => model.results().get(id) };
  },
  makePromptEngine: () => {
    let prompt: string | undefined;
    const step: FauxResponseStep = (context) => {
      const user = context.messages.findLast((m) => m.role === "user");
      prompt = typeof user?.content === "string" ? user.content : user?.content.map((c) => (c.type === "text" ? c.text : "")).join("");
      return fauxAssistantMessage("hi");
    };
    return { engine: piEngineOn([step]).engine, promptText: () => prompt };
  },
  makeRememberEngine: () => {
    const { toolUseId: id, scope, name, description, content } = REMEMBER_CALL;
    const model = callingTools([{ name: "remember", args: { scope, name, description, content }, id }]);
    return { engine: piEngineOn(model.steps).engine, toolResult: () => model.results().get(id) };
  },
  makeForgetEngine: () => {
    const { toolUseId: id, scope, name } = FORGET_CALL;
    const model = callingTools([{ name: "forget", args: { scope, name }, id }]);
    return { engine: piEngineOn(model.steps).engine, toolResult: () => model.results().get(id) };
  },
  makeStartupTextEngine: () => {
    let prompt: string | undefined;
    const step: FauxResponseStep = (context) => {
      prompt = JSON.stringify(context.messages.filter((m) => m.role === "system")).replaceAll("\\n", "\n");
      return fauxAssistantMessage("hi");
    };
    return { engine: piEngineOn([step]).engine, startupText: () => prompt };
  },
  makeArchiveFileEngine: () => {
    const { toolUseId: id, path } = ARCHIVE_FILE_CALL;
    const model = callingTools([{ name: "archive_file", args: { path }, id }]);
    return { engine: piEngineOn(model.steps).engine, toolResult: () => model.results().get(id) };
  },
};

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
