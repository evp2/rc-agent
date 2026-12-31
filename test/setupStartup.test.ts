import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { FakeHarness } from "../src/harness/fakeHarness.ts";
import type { Harness, OpenOptions, SetupProblem } from "../src/harness/types.ts";
import { runConnector } from "../src/session/loop.ts";

async function connector(t: TestContext, declaration: unknown, unsupported?: SetupProblem[]) {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.end(JSON.stringify({ session_id: "s", secret: "k", phone_url: "http://127.0.0.1/", netlify_url: "", control_url: "" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const projectDir = mkdtempSync(join(tmpdir(), "crc-setup-start-"));
  mkdirSync(join(projectDir, "tidy"));
  writeFileSync(join(projectDir, "tidy", "SKILL.md"), "Tidy up.");
  const harnessSetupIn = join(projectDir, "setup.json");
  writeFileSync(harnessSetupIn, JSON.stringify({ harnessSetup: declaration }));

  const calls: string[] = [];
  const fake = new FakeHarness({ unsupportedSetup: unsupported, handlerFor: () => async () => undefined });
  const harness: Harness = {
    kind: fake.kind,
    capabilities: fake.capabilities,
    verify: async (setup) => void calls.push(`verify ${setup?.skills.map((s) => s.name)}`),
    checkSetup: (setup) => {
      calls.push(`check ${setup.skills.map((s) => s.name)}`);
      return fake.checkSetup();
    },
    open: async (options) => {
      calls.push(`open ${options.setup?.skills.map((s) => s.name)}`);
      throw new Error("far enough");
    },
  };
  const run = () =>
    runConnector(
      {
        relayBaseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        connectorCredential: "c",
        projectDir,
        harnessSetupIn,
        provider: { type: "anthropic" },
      },
      harness,
    );
  return { run, calls, requests };
}

test("a build failure stops the connector before the Harness is touched or a relay session exists", async (t) => {
  const { run, calls, requests } = await connector(t, { skills: [{ path: "gone" }, { path: "lost" }] });
  await assert.rejects(run(), /harnessSetup\.skills\[0\]: folder not found.*\n.*harnessSetup\.skills\[1\]: folder not found/);
  assert.deepEqual(calls, []);
  assert.deepEqual(requests, []);
});

test("an item the Harness can't honour stops the connector before a relay session exists", async (t) => {
  const { run, calls, requests } = await connector(t, { skills: [{ path: "tidy" }] }, [
    { item: "Skill 'tidy'", reason: "this Harness has no Skills" },
  ]);
  await assert.rejects(run(), /Skill 'tidy': this Harness has no Skills/);
  assert.deepEqual(calls, ["check tidy"]);
  assert.deepEqual(requests, []);
});

test("a setup the Harness accepts is checked, the Harness verified, a relay session made, and the Harness opened with the setup", async (t) => {
  const { run, calls, requests } = await connector(t, { skills: [{ path: "tidy" }] });
  await assert.rejects(run(), /far enough/);
  assert.deepEqual(calls, ["check tidy", "verify tidy", "open tidy"]);
  assert.deepEqual(requests, ["POST /sessions"]);
});

const setup = { skills: [], agents: [], instructions: [], mcpServers: [], secrets: [], generatedDir: "/nowhere" };
const options: OpenOptions = { projectDir: "/tmp", setup, onQuestion: () => new Promise(() => undefined) };

test("FakeHarness: open refuses a setup it can't honour", async () => {
  const harness = new FakeHarness({
    unsupportedSetup: [{ item: "Skill 'x'", reason: "no" }],
    handlerFor: () => async () => undefined,
  });
  await assert.rejects(harness.open(options), /Skill 'x': no/);
});
