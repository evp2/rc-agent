import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test, type TestContext } from "node:test";

import { FakeHarness, sayAndFinish } from "../src/harness/fakeHarness.ts";
import type { Harness, OpenOptions, SetupProblem } from "../src/harness/types.ts";
import { HarnessSetupError } from "../src/harnessSetup.ts";
import type { EventInput } from "../src/relay/client.ts";
import type { StartReport } from "../src/startReport.ts";

// The state directory is fixed under HOME when the module loads.
const home = mkdtempSync(join(tmpdir(), "crc-setup-resume-home-"));
process.env.HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));
const { statePath } = await import("../src/state.ts");
const { runConnector } = await import("../src/session/loop.ts");

const WAITING = { seq: "2", text: "carry on", created_at: "2026-12-01T00:00:00.000Z" };

async function pairedConnector(t: TestContext, { sessionStatus = 200, eventsStatus = 200 } = {}) {
  const requests: string[] = [];
  const events: EventInput[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const { pathname, searchParams } = new URL(req.url!, "http://x");
    requests.push(`${req.method} ${pathname}`);
    const json = (status: number, body: unknown) => res.writeHead(status).end(JSON.stringify(body));
    if (pathname === "/sessions/sess-1" && req.method === "GET") return json(sessionStatus, {});
    if (pathname.endsWith("/events")) {
      const posted = (JSON.parse(Buffer.concat(chunks).toString()) as { events: EventInput[] }).events;
      if (eventsStatus === 200) events.push(...posted);
      return json(eventsStatus, { accepted: posted.length });
    }
    if (pathname.endsWith("/commands")) {
      return searchParams.get("since") === "1" ? json(200, { commands: [WAITING] }) : json(410, {});
    }
    json(200, {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const projectDir = mkdtempSync(join(tmpdir(), "crc-setup-resume-"));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(projectDir, { recursive: true, force: true });
  });
  t.mock.method(console, "log", () => undefined);
  t.mock.method(console, "error", () => undefined);

  const relayBaseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const saved = statePath(projectDir, "claude");
  mkdirSync(dirname(saved), { recursive: true });
  writeFileSync(
    saved,
    JSON.stringify({
      version: 1,
      projectDir,
      relayBaseUrl,
      sessionId: "sess-1",
      secret: "k",
      phoneUrl: `${relayBaseUrl}/?s=sess-1&k=k`,
      controlUrl: "https://control.example/c/A",
      commandCursor: "1",
      conversationId: "conv-kept",
      harness: "claude",
      pid: 1,
      startedAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    }),
  );

  const harnessSetupIn = join(projectDir, "setup.json");
  const declare = (declaration: unknown) => writeFileSync(harnessSetupIn, JSON.stringify({ harnessSetup: declaration }));
  const declareSkill = (path: string) => declare({ skills: [{ path }] });
  const reports: StartReport[] = [];
  const opened: OpenOptions[] = [];
  const ran: (string | undefined)[] = [];
  const start = (unsupportedSetup?: SetupProblem[], failVerify?: Error) => {
    const fake = new FakeHarness({
      unsupportedSetup,
      failVerify,
      conversationId: "conv-kept",
      handlerFor: (_cause, text) => {
        ran.push(text);
        return sayAndFinish("done");
      },
    });
    const harness: Harness = {
      kind: fake.kind,
      capabilities: fake.capabilities,
      verify: () => fake.verify(),
      checkSetup: () => fake.checkSetup(),
      open: (options) => {
        opened.push(options);
        return fake.open(options);
      },
    };
    return runConnector({ relayBaseUrl, connectorCredential: "c", projectDir, harnessSetupIn, provider: { type: "anthropic" } }, harness, (report) => void reports.push(report));
  };
  return { projectDir, saved, declare, declareSkill, start, reports, requests, events, opened, ran };
}

test("a build failure on Resume is posted to the Session, and the next good start carries on in it", async (t) => {
  const c = await pairedConnector(t);
  const before = readFileSync(c.saved, "utf8");
  c.declareSkill("tidy");

  await assert.rejects(c.start(), /harnessSetup\.skills\[0\]: folder not found/);
  assert.equal(c.events.length, 1);
  assert.equal(c.events[0].type, "error");
  assert.match(c.events[0].text!, /harnessSetup\.skills\[0\]: folder not found/);
  assert.deepEqual(c.requests.filter((r) => /\/(end|commands|in-flight)$|POST \/sessions$/.test(r)), []);
  assert.equal(readFileSync(c.saved, "utf8"), before);

  mkdirSync(join(c.projectDir, "tidy"));
  writeFileSync(join(c.projectDir, "tidy", "SKILL.md"), "Tidy up.");
  const handle = await c.start();
  await handle.done;
  assert.equal(handle.resumed, true);
  assert.equal(handle.sessionId, "sess-1");
  assert.deepEqual(c.opened.map((o) => [o.resume, o.setup?.skills.map((s) => s.name)]), [["conv-kept", ["tidy"]]]);
  assert.deepEqual(c.ran, ["carry on"]);
});

test("an item the Harness can't honour is posted to the Session on Resume too", async (t) => {
  const c = await pairedConnector(t);
  mkdirSync(join(c.projectDir, "tidy"));
  writeFileSync(join(c.projectDir, "tidy", "SKILL.md"), "Tidy up.");
  c.declareSkill("tidy");
  await assert.rejects(c.start([{ item: "Skill 'tidy'", reason: "this Harness has no Skills" }]), /no Skills/);
  assert.deepEqual(c.events.map((e) => e.type), ["error"]);
  assert.match(c.events[0].text!, /Skill 'tidy': this Harness has no Skills/);
});

test("a setup that verify() refuses is reported to `start` and posted on Resume, and the next good start carries on", async (t) => {
  const c = await pairedConnector(t);
  const before = readFileSync(c.saved, "utf8");
  c.declare({});
  const refusal = new HarnessSetupError([{ item: "Skill 'tidy'", reason: "the runtime drops it" }]);
  await assert.rejects(c.start(undefined, refusal), refusal);
  assert.deepEqual(c.reports.at(-1), { type: "build_failed", message: refusal.message });
  assert.deepEqual(c.events.map((e) => e.type), ["error"]);
  assert.match(c.events[0].text!, /Skill 'tidy': the runtime drops it/);
  assert.deepEqual(c.requests.filter((r) => /\/(end|commands|in-flight)$|POST \/sessions$/.test(r)), []);
  assert.equal(readFileSync(c.saved, "utf8"), before);

  const handle = await c.start();
  await handle.done;
  assert.equal(handle.sessionId, "sess-1");
  assert.deepEqual(c.ran, ["carry on"]);
});

test("a verify() failure that isn't about the setup is neither reported as a build failure nor posted", async (t) => {
  const c = await pairedConnector(t);
  c.declare({});
  await assert.rejects(c.start(undefined, new Error("nobody is signed in")), /nobody is signed in/);
  assert.deepEqual(c.reports.map((r) => r.type), ["building", "built"]);
  assert.deepEqual(c.requests, []);
});

test("an MCP server that can't be used is reported to `start` and posted on Resume, without its secret", async (t) => {
  const c = await pairedConnector(t);
  const failure = () => c.reports.flatMap((r) => (r.type === "build_failed" ? [r.message] : [])).at(-1)!;
  c.declare({ mcpServers: { tracker: { type: "http", url: "http://127.0.0.1:1/", headers: { Authorization: "Bearer ${CRC_TEST_TOKEN}" } } } });

  await assert.rejects(c.start(), /CRC_TEST_TOKEN is not set/);
  assert.match(failure(), /harnessSetup\.mcpServers\.tracker\.headers\.Authorization: CRC_TEST_TOKEN is not set/);
  assert.ok(c.events[0].text!.endsWith(failure()));

  process.env.CRC_TEST_TOKEN = "hunter2";
  t.after(() => void delete process.env.CRC_TEST_TOKEN);
  await assert.rejects(c.start([{ item: "MCP server 'tracker'", reason: "refused 'Bearer hunter2'" }]), /refused 'Bearer \*\*\*'/);
  assert.match(failure(), /MCP server 'tracker': refused 'Bearer \*\*\*'/);
  assert.ok(c.events[1].text!.endsWith(failure()));
  assert.equal(c.events.length, 2);
});

test("a build failure creates no Session in place of one that has ended", async (t) => {
  const c = await pairedConnector(t, { sessionStatus: 410 });
  c.declareSkill("gone");
  await assert.rejects(c.start(), /harnessSetup\.skills\[0\]: folder not found/);
  assert.deepEqual(c.requests, ["GET /sessions/sess-1"]);
});

test("a relay that refuses the report doesn't hide the build failure", async (t) => {
  const c = await pairedConnector(t, { eventsStatus: 500 });
  c.declareSkill("gone");
  await assert.rejects(c.start(), /harnessSetup\.skills\[0\]: folder not found/);
});
