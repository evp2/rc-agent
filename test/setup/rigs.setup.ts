import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";

import { HARNESS_KINDS, type HarnessKind } from "../../src/harness/types.ts";
import { claudeExactness } from "./claudeExactness.ts";
import { copilotExactness } from "./copilotExactness.ts";
import type { ExactnessRig } from "./exactnessSuite.ts";
import { piExactness } from "./piExactness.ts";

const RIGS: Partial<Record<HarnessKind, ExactnessRig>> = {
  claude: claudeExactness,
  copilot: copilotExactness,
  pi: piExactness,
};

for (const kind of HARNESS_KINDS) {
  test(`${kind}: the Harness has an exactness rig, and a file that runs the suite with it`, () => {
    const rig = RIGS[kind];
    assert.ok(rig, `Harness kind "${kind}" has no exactness rig`);
    assert.equal(rig.kind, kind);
    assert.ok(existsSync(new URL(`./${kind}.setup.ts`, import.meta.url)), `test/setup/${kind}.setup.ts is missing`);
    assert.ok(rig.foundFiles, "foundFiles is what shows that a Harness is exact");
  });
}
