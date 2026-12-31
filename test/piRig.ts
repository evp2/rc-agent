import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { type FauxResponseStep, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";

import type { ConnectorToolResult } from "../src/harness/fakeHarness.ts";
import type { Harness } from "../src/harness/types.ts";
import { connectorToolHooks, memoryToolHooks } from "./connectorToolHooks.ts";
import { QUESTION_CALL, type HarnessGuaranteeRig } from "./harnessGuaranteeSuite.ts";
import { callingTools, freshProjectDir, piHarnessOn, startingShell, untilAborted } from "./piDoubles.ts";

export const piRig: HarnessGuaranteeRig = {
  makeSimpleHarness: () => piHarnessOn([fauxAssistantMessage("hi")]).harness,
  makeErroringHarness: () =>
    piHarnessOn([fauxAssistantMessage("", { stopReason: "error", errorMessage: "model call failed" })]).harness,
  makeHangingHarness: () => piHarnessOn([untilAborted]).harness,
  makeQueueingHarness: () => piHarnessOn([fauxAssistantMessage("first"), fauxAssistantMessage("second")]).harness,
  makeSteerableHarness: () => {
    let steered!: () => void;
    const steer = new Promise<void>((resolve) => (steered = resolve));
    const { harness } = piHarnessOn([
      async () => {
        await steer;
        return fauxAssistantMessage(fauxToolCall("bash", { command: "true" }), { stopReason: "toolUse" });
      },
      fauxAssistantMessage("corrected"),
    ]);
    return releasedBySteer(harness, steered);
  },
  killsBackgroundTasks: true,
  makeBackgroundTaskHarness: () => piHarnessOn([startingShell("sleep 30"), untilAborted]).harness,
  makeWakingBackgroundTaskHarness: () =>
    piHarnessOn([startingShell("sleep 0.3"), fauxAssistantMessage("started it"), fauxAssistantMessage("it finished")])
      .harness,
  makeContextPercentageHarness: () => ({
    harness: piHarnessOn([fauxAssistantMessage("hi")], { model: { contextWindow: 40_000 }, contextTokens: [10_120] }).harness,
    percentage: 25,
  }),
  // Pi keeps the last 20,000 tokens, so without a longer first reply it would have nothing to compact.
  makeCompactingHarness: () => ({
    harness: piHarnessOn(
      [
        fauxAssistantMessage("word ".repeat(20_000)),
        fauxAssistantMessage(fauxToolCall("bash", { command: "true" }), { stopReason: "toolUse" }),
        fauxAssistantMessage("## Goal\nsaid hello"),
        fauxAssistantMessage("done"),
      ],
      { model: { contextWindow: 40_000 }, contextTokens: [20_000, 32_000, 500, 4_720] },
    ).harness,
    prompts: ["hello", "run something"],
    compacted: undefined,
    ended: 12,
  }),
  makeLocalCommandHarness: () => ({ harness: piHarnessOn([fauxAssistantMessage("a reply")]).harness, command: "session" }),
  makeQuestionHarness: () => {
    const { toolUseId: id, questions } = QUESTION_CALL;
    const model = callingTools([{ name: "ask_user_question", args: { questions }, id }]);
    return { harness: piHarnessOn(model.steps).harness, answerText: () => model.results().get(id)?.text };
  },
  ...connectorToolHooks(toolCallingHarness),
  makePromptHarness: () => {
    let prompt: string | undefined;
    const step: FauxResponseStep = (context) => {
      const user = context.messages.findLast((m) => m.role === "user");
      prompt = typeof user?.content === "string" ? user.content : user?.content.map((c) => (c.type === "text" ? c.text : "")).join("");
      return fauxAssistantMessage("hi");
    };
    return { harness: piHarnessOn([step]).harness, promptText: () => prompt };
  },
  ...memoryToolHooks(toolCallingHarness),
  makeStartupTextHarness: () => {
    let prompt: string | undefined;
    const step: FauxResponseStep = (context) => {
      prompt = JSON.stringify(context.messages.filter((m) => m.role === "system")).replaceAll("\\n", "\n");
      return fauxAssistantMessage("hi");
    };
    return { harness: piHarnessOn([step]).harness, startupText: () => prompt };
  },
  makeRefusingHarness: () => ({
    harness: piHarnessOn([]).harness,
    refused: { mcpServers: [{ name: "old", type: "sse", url: "http://127.0.0.1:9/sse", headers: {} }] },
    item: "MCP server 'old'",
  }),
  makeUnreachableServerHarness: () => piHarnessOn([fauxAssistantMessage("hi")]).harness,
  makeUndeclaredHarness: (projectDir) => {
    const homeDir = freshProjectDir();
    const planted = {
      [join(dirname(projectDir), "AGENTS.md")]: "FOUND-ABOVE",
      [join(projectDir, "AGENTS.md")]: "FOUND-IN-PROJECT",
      [join(homeDir, ".claude", "skills", "users", "SKILL.md")]: "---\nname: users\ndescription: FOUND-USER-SKILL\n---\n",
    };
    for (const [path, text] of Object.entries(planted)) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    }
    let found: string[] | undefined;
    const step: FauxResponseStep = (context) => {
      found = [...new Set(JSON.stringify(context).match(/FOUND-[A-Z-]+/g))].sort();
      return fauxAssistantMessage("hi");
    };
    return {
      harness: piHarnessOn([step], { homeDir }).harness,
      given: () => found,
      undeclared: ["FOUND-ABOVE", "FOUND-IN-PROJECT", "FOUND-USER-SKILL"],
    };
  },
};

function toolCallingHarness(
  name: string,
  toolUseId: string,
  args: Record<string, string>,
): { harness: Harness; toolResult(): ConnectorToolResult | undefined } {
  const model = callingTools([{ name, args, id: toolUseId }]);
  return { harness: piHarnessOn(model.steps).harness, toolResult: () => model.results().get(toolUseId) };
}

function releasedBySteer(harness: Harness, hook: () => void): Harness {
  return {
    kind: harness.kind,
    capabilities: harness.capabilities,
    verify: () => harness.verify(),
    checkSetup: (setup) => harness.checkSetup(setup),
    open: async (options) => {
      const session = await harness.open(options);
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
