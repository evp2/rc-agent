import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { FakeHarness } from "../src/harness/fakeHarness.ts";
import type { Harness, HarnessKind } from "../src/harness/types.ts";
import type { ConnectorState } from "../src/state.ts";

// The state directory lives under the home directory, fixed when the module
// loads -- so point HOME at a scratch directory first, then load it.
process.env.HOME = mkdtempSync(join(tmpdir(), "crc-relay-move-home-"));
const { statePath } = await import("../src/state.ts");
const { runConnector } = await import("../src/session/loop.ts");

const OLD_RELAY = "https://old-relay.example";
const SESSION_ID = "sess-1";
const SECRET = "s3 cret";
const SHARE_URL = "https://netlify.example/s/abc";
const CONTROL_URL = "https://netlify.example/c/ABC";
const CONVERSATION_ID = "conv-kept";

/**
 * A relay on localhost that answers `sessionStatus` for {@link SESSION_ID}
 * and mints `sess-new` on create. Every poll for Commands answers 410, so the
 * loop stops itself right after starting.
 */
async function fakeRelay(t: TestContext, sessionStatus = 200) {
  const requests: string[] = [];
  let baseUrl = "";
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const { pathname } = new URL(req.url!, "http://x");
    const json = (status: number, body: unknown) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.method === "GET" && pathname === `/sessions/${SESSION_ID}`) json(sessionStatus, {});
    else if (req.method === "GET" && pathname.endsWith("/commands")) json(410, {});
    else if (req.method === "POST" && pathname === "/sessions") {
      json(200, {
        session_id: "sess-new",
        secret: "new-secret",
        phone_url: `${baseUrl}/?s=sess-new&k=new-secret`,
        netlify_url: "https://netlify.example/s/new",
        control_url: "https://netlify.example/c/NEW",
      });
    } else json(200, {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { baseUrl, requests };
}

/** A fake Harness that already holds {@link CONVERSATION_ID}, recording what each `open()` asked to resume. */
function recordingHarness(kind: HarnessKind) {
  const fake = new FakeHarness({
    kind,
    conversationId: CONVERSATION_ID,
    freshConversationId: "conv-fresh",
    handlerFor: () => async () => undefined,
  });
  const resumes: (string | undefined)[] = [];
  const harness: Harness = {
    kind: fake.kind,
    capabilities: fake.capabilities,
    verify: () => fake.verify(),
    checkSetup: () => fake.checkSetup(),
    open: (options) => {
      resumes.push(options.resume);
      return fake.open(options);
    },
  };
  return { harness, resumes };
}

function savedState(projectDir: string, overrides: Partial<ConnectorState> = {}): ConnectorState {
  return {
    version: 1,
    projectDir,
    relayBaseUrl: OLD_RELAY,
    sessionId: SESSION_ID,
    secret: SECRET,
    phoneUrl: `${OLD_RELAY}/?s=${SESSION_ID}&k=${encodeURIComponent(SECRET)}`,
    staticUrl: SHARE_URL,
    controlUrl: CONTROL_URL,
    conversationId: CONVERSATION_ID,
    harness: "claude",
    pid: 1,
    startedAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

/**
 * Saves `state` where a Connector for `projectDir` on `harnessKind` looks for
 * it, then runs that Connector against `relayBaseUrl` until its loop stops.
 */
async function startFromSavedState(
  t: TestContext,
  opts: { relayBaseUrl: string; state: (projectDir: string) => ConnectorState; harnessKind?: HarnessKind },
) {
  const projectDir = mkdtempSync(join(tmpdir(), "crc-relay-move-"));
  const harnessKind = opts.harnessKind ?? "claude";
  const path = statePath(projectDir, harnessKind);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(opts.state(projectDir)));

  const { harness, resumes } = recordingHarness(harnessKind);
  const log = t.mock.method(console, "log", () => undefined);
  const handle = await runConnector(
    {
      relayBaseUrl: opts.relayBaseUrl,
      connectorCredential: "c",
      projectDir,
      provider: { type: "copilot", model: "auto" },
    },
    harness,
  );
  await handle.done;

  const saved = JSON.parse(readFileSync(path, "utf-8")) as ConnectorState;
  const logged = log.mock.calls.map((c) => c.arguments.join(" ")).join("\n");
  return { handle, resumes, saved, logged };
}

test("state saved under another relay address Resumes at the current one and keeps its session and Conversation", async (t) => {
  const relay = await fakeRelay(t);

  const { handle, resumes, saved, logged } = await startFromSavedState(t, {
    relayBaseUrl: relay.baseUrl,
    state: (projectDir) => savedState(projectDir),
  });

  assert.equal(handle.resumed, true);
  assert.equal(handle.sessionId, SESSION_ID);
  assert.equal(relay.requests.includes("POST /sessions"), false);
  assert.deepEqual(resumes, [CONVERSATION_ID]);

  const phoneUrl = `${relay.baseUrl}/?s=sess-1&k=s3%20cret`;
  assert.equal(handle.phoneUrl, phoneUrl);
  assert.equal(handle.staticUrl, SHARE_URL);
  assert.equal(handle.controlUrl, CONTROL_URL);

  assert.equal(saved.relayBaseUrl, relay.baseUrl);
  assert.equal(saved.phoneUrl, phoneUrl);
  assert.equal(saved.staticUrl, SHARE_URL);
  assert.equal(saved.controlUrl, CONTROL_URL);
  assert.equal(saved.sessionId, SESSION_ID);
  assert.equal(saved.conversationId, CONVERSATION_ID);

  assert.match(logged, new RegExp(`relay address changed from ${OLD_RELAY} to ${relay.baseUrl}`, "i"));
  assert.match(logged, /kept session sess-1/i);
});

for (const [status, meaning] of [
  [410, "ended"],
  [404, "unknown"],
] as const) {
  test(`a relay that reports the session ${meaning} at the new address produces a fresh session`, async (t) => {
    const relay = await fakeRelay(t, status);

    const { handle, resumes, saved } = await startFromSavedState(t, {
      relayBaseUrl: relay.baseUrl,
      state: (projectDir) => savedState(projectDir),
    });

    assert.equal(handle.resumed, false);
    assert.equal(handle.sessionId, "sess-new");
    assert.equal(handle.phoneUrl, `${relay.baseUrl}/?s=sess-new&k=new-secret`);
    assert.deepEqual(resumes, [undefined]);
    assert.equal(saved.sessionId, "sess-new");
  });
}

test("state saved for a different project directory is ignored", async (t) => {
  const relay = await fakeRelay(t);

  const { handle, resumes } = await startFromSavedState(t, {
    relayBaseUrl: relay.baseUrl,
    state: () => savedState("/somewhere/else", { relayBaseUrl: relay.baseUrl }),
  });

  assert.equal(handle.sessionId, "sess-new");
  assert.deepEqual(resumes, [undefined]);
  assert.equal(relay.requests.includes(`GET /sessions/${SESSION_ID}`), false);
});

test("state saved by a different Harness is ignored", async (t) => {
  const relay = await fakeRelay(t);

  const { handle, resumes } = await startFromSavedState(t, {
    relayBaseUrl: relay.baseUrl,
    harnessKind: "copilot",
    state: (projectDir) => savedState(projectDir, { relayBaseUrl: relay.baseUrl, harness: "claude" }),
  });

  assert.equal(handle.sessionId, "sess-new");
  assert.deepEqual(resumes, [undefined]);
  assert.equal(relay.requests.includes(`GET /sessions/${SESSION_ID}`), false);
});
