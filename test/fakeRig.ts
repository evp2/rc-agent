import {
  FakeHarness,
  compactAndFinish,
  failWith,
  hangUntilStopped,
  sayAndFinish,
  startBackgroundTaskAndFinish,
  type ConnectorToolResult,
  type FakeHarnessScript,
  type FakeTurnContext,
} from "../src/harness/fakeHarness.ts";
import {
  ARCHIVE_FILE_CALL,
  FORGET_CALL,
  QUESTION_CALL,
  REMEMBER_CALL,
  SEND_DISPATCH_CALL,
  SHOW_IMAGE_CALL,
  UNREACHABLE_SERVER,
  type HarnessGuaranteeRig,
} from "./harnessGuaranteeSuite.ts";

function toolCallingHarness(call: (ctx: FakeTurnContext) => Promise<unknown>, capabilities?: FakeHarnessScript["capabilities"]) {
  let seen: ConnectorToolResult | undefined;
  const harness = new FakeHarness({
    capabilities,
    handlerFor: () => async (ctx) => {
      await call(ctx);
      seen = ctx.lastToolResult;
      return { outcome: "success" };
    },
  });
  return { harness, toolResult: () => seen };
}

export const fakeRig: HarnessGuaranteeRig = {
  makeSimpleHarness: () =>
    new FakeHarness({ handlerFor: () => sayAndFinish("hi") }),

  makeErroringHarness: () =>
    new FakeHarness({ handlerFor: () => failWith("boom") }),

  makeHangingHarness: () =>
    new FakeHarness({ handlerFor: () => hangUntilStopped() }),

  makeQueueingHarness: () =>
    new FakeHarness({
      handlerFor: (_cause, text) => sayAndFinish(text === "second" ? "second done" : "first done"),
    }),

  makeSteerableHarness: () =>
    new FakeHarness({
      handlerFor: (cause) => (cause === "steer" ? sayAndFinish("corrected") : hangUntilStopped()),
    }),

  killsBackgroundTasks: true,

  makeBackgroundTaskHarness: () =>
    new FakeHarness({
      handlerFor: () => async (ctx) => {
        ctx.emit({ type: "task_started", taskId: "bg-1", description: "a long job", ambient: false });
        await ctx.waitForStop();
        return { outcome: "stopped" };
      },
    }),

  makeWakingBackgroundTaskHarness: () =>
    new FakeHarness({
      wakesOnSettle: true,
      handlerFor: (cause) =>
        cause === "harness"
          ? sayAndFinish("it finished")
          : startBackgroundTaskAndFinish("bg-1", new Promise((resolve) => setTimeout(resolve, 20))),
    }),

  makeContextPercentageHarness: () => ({
    harness: new FakeHarness({ handlerFor: () => async () => ({ outcome: "success", contextPercentage: 25 }) }),
    percentage: 25,
  }),

  makeCompactingHarness: () => ({
    harness: new FakeHarness({
      handlerFor: (_cause, text) =>
        text === "/compact" ? compactAndFinish(160_000, 32_000, 16) : async () => ({ outcome: "success", contextPercentage: 80 }),
    }),
    prompts: ["hello", "/compact"],
    compacted: 16,
    ended: 16,
  }),

  makeLocalCommandHarness: () => ({
    harness: new FakeHarness({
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

  makeQuestionHarness: () => {
    let answer: string | undefined;
    const harness = new FakeHarness({
      handlerFor: () => async (ctx) => {
        answer = JSON.stringify((await ctx.ask(QUESTION_CALL)).answers);
        return { outcome: "success" };
      },
    });
    return { harness, answerText: () => answer };
  },

  makeShowImageHarness: () => toolCallingHarness((ctx) => ctx.showImage(SHOW_IMAGE_CALL)),

  makeArchiveFileHarness: () => toolCallingHarness((ctx) => ctx.archiveFile(ARCHIVE_FILE_CALL)),

  makeListSiblingsHarness: () => toolCallingHarness((ctx) => ctx.listSiblings()),

  makeSendDispatchHarness: () =>
    toolCallingHarness((ctx) => ctx.sendDispatch({ to: SEND_DISPATCH_CALL.to, text: SEND_DISPATCH_CALL.text })),

  makeRememberHarness: () => toolCallingHarness((ctx) => ctx.remember(REMEMBER_CALL), { memory: true }),

  makeForgetHarness: () => toolCallingHarness((ctx) => ctx.forget(FORGET_CALL), { memory: true }),

  makePromptHarness: () => {
    let seen: string | undefined;
    const harness = new FakeHarness({
      handlerFor: () => async (ctx) => {
        seen = ctx.text;
        return { outcome: "success" };
      },
    });
    return { harness, promptText: () => seen };
  },

  makeStartupTextHarness: () => {
    let seen: string | undefined;
    const harness = new FakeHarness({
      capabilities: { memory: true },
      handlerFor: () => async (ctx) => {
        seen = ctx.startupText;
        return { outcome: "success" };
      },
    });
    return { harness, startupText: () => seen };
  },

  makeRefusingHarness: () => ({
    harness: new FakeHarness({
      unsupportedSetup: [{ item: "MCP server 'old'", reason: "the fake Harness can't use it" }],
      handlerFor: () => sayAndFinish("hi"),
    }),
    refused: { mcpServers: [{ name: "old", type: "sse", url: "http://127.0.0.1:9/sse", headers: {} }] },
    item: "MCP server 'old'",
  }),

  makeUnreachableServerHarness: () =>
    new FakeHarness({ unavailableServers: { [UNREACHABLE_SERVER]: "refused" }, handlerFor: () => sayAndFinish("hi") }),

  makeUndeclaredHarness: () => {
    let seen: unknown;
    const harness = new FakeHarness({
      handlerFor: () => async (ctx) => {
        seen = { setup: ctx.setup };
        return { outcome: "success" };
      },
    });
    return { harness, given: () => seen, undeclared: { setup: undefined } };
  },
};
