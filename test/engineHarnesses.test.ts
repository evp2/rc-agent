import assert from "node:assert/strict";
import { test } from "node:test";

import { ENGINE_KINDS, type EngineKind } from "../src/engine/types.ts";
import { claudeHarness } from "./claudeHarness.ts";
import { copilotHarness } from "./copilotHarness.ts";
import type { EngineGuaranteeHarness } from "./engineGuaranteeSuite.ts";
import { fakeHarness } from "./fakeHarness.ts";
import { piHarness } from "./piHarness.ts";

type Hook = keyof EngineGuaranteeHarness;

const HARNESSES: Partial<Record<EngineKind, EngineGuaranteeHarness>> = {
  claude: claudeHarness,
  copilot: copilotHarness,
  pi: piHarness,
};

const REQUIRED_HOOKS: Record<Hook, "always" | "memory"> = {
  makeSimpleEngine: "always",
  makeErroringEngine: "always",
  makeHangingEngine: "always",
  makeQueueingEngine: "always",
  makeSteerableEngine: "always",
  makeBackgroundTaskEngine: "always",
  killsBackgroundTasks: "always",
  makeWakingBackgroundTaskEngine: "always",
  makeContextPercentageEngine: "always",
  makeCompactingEngine: "always",
  makeLocalCommandEngine: "always",
  makeQuestionEngine: "always",
  makeShowImageEngine: "always",
  makeArchiveFileEngine: "always",
  makeListSiblingsEngine: "always",
  makeSendDispatchEngine: "always",
  makePromptEngine: "always",
  makeRememberEngine: "memory",
  makeForgetEngine: "memory",
  makeStartupTextEngine: "memory",
};

const EXEMPTIONS: readonly { kind: EngineKind; hook: Hook }[] = [];

function missingHooks(harness: EngineGuaranteeHarness, memory: boolean): Hook[] {
  return (Object.keys(REQUIRED_HOOKS) as Hook[]).filter(
    (hook) => !harness[hook] && (REQUIRED_HOOKS[hook] === "always" || memory),
  );
}

for (const kind of ENGINE_KINDS) {
  test(`${kind}: the guarantee suite's harness has every hook the Engine must supply`, () => {
    const harness = HARNESSES[kind];
    assert.ok(harness, `Engine kind "${kind}" has no guarantee-suite harness`);
    const missing = missingHooks(harness, harness.makeSimpleEngine().capabilities.memory).filter(
      (hook) => !EXEMPTIONS.some((exempt) => exempt.kind === kind && exempt.hook === hook),
    );
    assert.deepEqual(missing, [], `the "${kind}" harness is missing: ${missing.join(", ")}`);
  });
}

test("FakeEngine: the guarantee suite's harness has every hook, the Memory ones included", () => {
  assert.deepEqual(missingHooks(fakeHarness, true), []);
});
