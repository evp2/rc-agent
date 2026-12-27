import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { FakeEngine } from "../src/engine/fakeEngine.ts";
import type { EngineKind, OpenOptions } from "../src/engine/types.ts";

// The state directory is fixed under HOME when its module loads.
const home = mkdtempSync(join(tmpdir(), "crc-connector-memory-home-"));
process.env.HOME = home;
const { MEMORY_ROOT } = await import("../src/session/memory.ts");
const { runConnector } = await import("../src/session/loop.ts");

const SIGNAL = new AbortController().signal;

/** A relay on localhost whose polls for Commands answer 410, so the loop stops itself right after starting. */
async function endedRelay(t: TestContext): Promise<string> {
  let baseUrl = "";
  const server = createServer((req, res) => {
    const { pathname } = new URL(req.url!, "http://x");
    const status = req.method === "GET" && pathname.endsWith("/commands") ? 410 : 200;
    const body =
      req.method === "POST" && pathname === "/sessions"
        ? { session_id: "s1", secret: "x", phone_url: `${baseUrl}/?s=s1&k=x` }
        : {};
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return baseUrl;
}

/** Runs a session on a fake Engine and returns what the session opened it with. */
async function openedWith(t: TestContext, kind: EngineKind, capabilities?: { memory?: boolean }): Promise<OpenOptions> {
  const engine = new FakeEngine({ kind, capabilities, handlerFor: () => async () => undefined });
  const open = t.mock.method(engine, "open");
  t.mock.method(console, "log", () => undefined);
  const projectDir = join(mkdtempSync(join(tmpdir(), "crc-connector-memory-")), "project");
  mkdirSync(projectDir);
  const handle = await runConnector(
    {
      relayBaseUrl: await endedRelay(t),
      connectorCredential: "c",
      projectDir,
      provider: { type: "copilot", model: "auto" },
    },
    engine,
  );
  await handle.done;
  return open.mock.calls[0]!.arguments[0];
}

test("an Engine without the Connector's Memory gets no remember, forget or startup text, whatever its name", async (t) => {
  for (const capabilities of [{ memory: false }, undefined]) {
    const options = await openedWith(t, "pi", capabilities);
    assert.equal(options.onRemember, undefined);
    assert.equal(options.onForget, undefined);
    assert.equal(options.startupText, undefined);
  }
});

test("an Engine that takes the Connector's Memory gets remember, forget and the startup text, whatever its name", async (t) => {
  assert.ok(MEMORY_ROOT.startsWith(home), "Memories go to the scratch home");
  const options = await openedWith(t, "claude", { memory: true });
  assert.ok(options.onRemember && options.onForget && options.startupText);

  const memory = { toolUseId: "r1", scope: "global", name: "editor", description: "Preferred editor", content: "vim" } as const;
  const remembered = await options.onRemember(memory, SIGNAL);
  assert.equal(remembered.saved, true);
  assert.ok(existsSync(join(MEMORY_ROOT, "global", "editor.md")));
  assert.match((await options.startupText()) ?? "", /editor: Preferred editor/);

  const outcome = await options.onForget({ toolUseId: "f1", scope: "global", name: "editor" }, SIGNAL);
  assert.equal(outcome.forgotten, true);
  assert.doesNotMatch((await options.startupText()) ?? "", /editor: Preferred editor/);
});
