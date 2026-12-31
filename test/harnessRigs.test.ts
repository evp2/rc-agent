import assert from "node:assert/strict";
import { test } from "node:test";

import { HARNESS_KINDS, type HarnessKind } from "../src/harness/types.ts";
import { claudeRig } from "./claudeRig.ts";
import { copilotRig } from "./copilotRig.ts";
import type { HarnessGuaranteeRig } from "./harnessGuaranteeSuite.ts";
import { fakeRig } from "./fakeRig.ts";
import { piRig } from "./piRig.ts";

type Hook = keyof HarnessGuaranteeRig;

const RIGS: Partial<Record<HarnessKind, HarnessGuaranteeRig>> = {
  claude: claudeRig,
  copilot: copilotRig,
  pi: piRig,
};

const REQUIRED_HOOKS: Record<Hook, "always" | "memory"> = {
  makeSimpleHarness: "always",
  makeErroringHarness: "always",
  makeHangingHarness: "always",
  makeQueueingHarness: "always",
  makeSteerableHarness: "always",
  makeBackgroundTaskHarness: "always",
  killsBackgroundTasks: "always",
  makeWakingBackgroundTaskHarness: "always",
  makeContextPercentageHarness: "always",
  makeCompactingHarness: "always",
  makeLocalCommandHarness: "always",
  makeQuestionHarness: "always",
  makeShowImageHarness: "always",
  makeArchiveFileHarness: "always",
  makeListSiblingsHarness: "always",
  makeSendDispatchHarness: "always",
  makePromptHarness: "always",
  makeRememberHarness: "memory",
  makeForgetHarness: "memory",
  makeStartupTextHarness: "memory",
  makeRefusingHarness: "always",
  makeUnreachableServerHarness: "always",
  makeUndeclaredHarness: "always",
};

function missingHooks(rig: HarnessGuaranteeRig, memory: boolean): Hook[] {
  return (Object.keys(REQUIRED_HOOKS) as Hook[]).filter(
    (hook) => !rig[hook] && (REQUIRED_HOOKS[hook] === "always" || memory),
  );
}

for (const kind of HARNESS_KINDS) {
  test(`${kind}: the guarantee suite's rig has every hook the Harness must supply`, () => {
    const rig = RIGS[kind];
    assert.ok(rig, `Harness kind "${kind}" has no guarantee-suite rig`);
    const missing = missingHooks(rig, rig.makeSimpleHarness().capabilities.memory);
    assert.deepEqual(missing, [], `the "${kind}" rig is missing: ${missing.join(", ")}`);
  });
}

test("FakeHarness: the guarantee suite's rig has every hook, the Memory ones included", () => {
  assert.deepEqual(missingHooks(fakeRig, true), []);
});
