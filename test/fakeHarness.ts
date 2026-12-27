import {
  FakeEngine,
  compactAndFinish,
  failWith,
  hangUntilStopped,
  sayAndFinish,
  startBackgroundTaskAndFinish,
  type ConnectorToolResult,
  type FakeEngineScript,
  type FakeTurnContext,
} from "../src/engine/fakeEngine.ts";
import {
  ARCHIVE_FILE_CALL,
  FORGET_CALL,
  QUESTION_CALL,
  REMEMBER_CALL,
  SEND_DISPATCH_CALL,
  SHOW_IMAGE_CALL,
  type EngineGuaranteeHarness,
} from "./engineGuaranteeSuite.ts";

function toolCallingEngine(call: (ctx: FakeTurnContext) => Promise<unknown>, capabilities?: FakeEngineScript["capabilities"]) {
  let seen: ConnectorToolResult | undefined;
  const engine = new FakeEngine({
    capabilities,
    handlerFor: () => async (ctx) => {
      await call(ctx);
      seen = ctx.lastToolResult;
      return { outcome: "success" };
    },
  });
  return { engine, toolResult: () => seen };
}

export const fakeHarness: EngineGuaranteeHarness = {
  makeSimpleEngine: () =>
    new FakeEngine({ handlerFor: () => sayAndFinish("hi") }),

  makeErroringEngine: () =>
    new FakeEngine({ handlerFor: () => failWith("boom") }),

  makeHangingEngine: () =>
    new FakeEngine({ handlerFor: () => hangUntilStopped() }),

  makeQueueingEngine: () =>
    new FakeEngine({
      handlerFor: (_cause, text) => sayAndFinish(text === "second" ? "second done" : "first done"),
    }),

  makeSteerableEngine: () =>
    new FakeEngine({
      handlerFor: (cause) => (cause === "steer" ? sayAndFinish("corrected") : hangUntilStopped()),
    }),

  killsBackgroundTasks: true,

  makeBackgroundTaskEngine: () =>
    new FakeEngine({
      handlerFor: () => async (ctx) => {
        ctx.emit({ type: "task_started", taskId: "bg-1", description: "a long job", ambient: false });
        await ctx.waitForStop();
        return { outcome: "stopped" };
      },
    }),

  makeWakingBackgroundTaskEngine: () =>
    new FakeEngine({
      wakesOnSettle: true,
      handlerFor: (cause) =>
        cause === "engine"
          ? sayAndFinish("it finished")
          : startBackgroundTaskAndFinish("bg-1", new Promise((resolve) => setTimeout(resolve, 20))),
    }),

  makeContextPercentageEngine: () => ({
    engine: new FakeEngine({ handlerFor: () => async () => ({ outcome: "success", contextPercentage: 25 }) }),
    percentage: 25,
  }),

  makeCompactingEngine: () => ({
    engine: new FakeEngine({
      handlerFor: (_cause, text) =>
        text === "/compact" ? compactAndFinish(160_000, 32_000, 16) : async () => ({ outcome: "success", contextPercentage: 80 }),
    }),
    prompts: ["hello", "/compact"],
    compacted: 16,
    ended: 16,
  }),

  makeLocalCommandEngine: () => ({
    engine: new FakeEngine({
      menu: { skills: [], localCommands: [{ name: "usage", description: "Show session usage", argumentHint: "" }] },
      handlerFor: (_cause, text) =>
        text === "/usage"
          ? async (ctx) => {
              ctx.emit({ type: "status", text: "Session usage" });
              return { outcome: "success" };
            }
          : sayAndFinish("a reply"),
    }),
    command: "usage",
  }),

  makeQuestionEngine: () => {
    let answer: string | undefined;
    const engine = new FakeEngine({
      handlerFor: () => async (ctx) => {
        answer = JSON.stringify((await ctx.ask(QUESTION_CALL)).answers);
        return { outcome: "success" };
      },
    });
    return { engine, answerText: () => answer };
  },

  makeShowImageEngine: () => toolCallingEngine((ctx) => ctx.showImage(SHOW_IMAGE_CALL)),

  makeArchiveFileEngine: () => toolCallingEngine((ctx) => ctx.archiveFile(ARCHIVE_FILE_CALL)),

  makeListSiblingsEngine: () => toolCallingEngine((ctx) => ctx.listSiblings()),

  makeSendDispatchEngine: () =>
    toolCallingEngine((ctx) => ctx.sendDispatch({ to: SEND_DISPATCH_CALL.to, text: SEND_DISPATCH_CALL.text })),

  makeRememberEngine: () => toolCallingEngine((ctx) => ctx.remember(REMEMBER_CALL), { memory: true }),

  makeForgetEngine: () => toolCallingEngine((ctx) => ctx.forget(FORGET_CALL), { memory: true }),

  makePromptEngine: () => {
    let seen: string | undefined;
    const engine = new FakeEngine({
      handlerFor: () => async (ctx) => {
        seen = ctx.text;
        return { outcome: "success" };
      },
    });
    return { engine, promptText: () => seen };
  },

  makeStartupTextEngine: () => {
    let seen: string | undefined;
    const engine = new FakeEngine({
      capabilities: { memory: true },
      handlerFor: () => async (ctx) => {
        seen = ctx.startupText;
        return { outcome: "success" };
      },
    });
    return { engine, startupText: () => seen };
  },
};
