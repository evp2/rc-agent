import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";

import type { ConnectorConfig } from "../src/config.ts";
import type { EventInput } from "../src/relay/client.ts";
import { putCli } from "./files.ts";

// The state directory is fixed under HOME when the module loads.
const home = realpathSync(mkdtempSync(join(tmpdir(), "crc-start-home-")));
process.env.HOME = home;
after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
const { isProcessAlive, statePath } = await import("../src/state.ts");
const { spawnDetached } = await import("../src/spawn.ts");

function folder(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "crc-start-")));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

/** Has `spawnDetached` launch a scripted process, which can `report`, `wait` and `publish` a Session. */
function launch(t: TestContext, script: string, timeoutMs: number) {
  const projectDir = folder(t);
  const entry = join(projectDir, "connector.mjs");
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  writeFileSync(
    entry,
    `import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { reportToStarter as report } from ${url("../src/startReport.ts")};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const publish = () => {
  const path = ${JSON.stringify(statePath(projectDir, "claude"))};
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ version: 1, sessionId: "s", secret: "k", harness: "claude", pid: process.pid, startedAt: new Date().toISOString() }));
};
${script}
`,
  );
  const argv = process.argv[1];
  process.argv[1] = entry;
  t.after(() => void (process.argv[1] = argv));
  const progress: string[] = [];
  const config: ConnectorConfig = { connectorCredential: "c", projectDir, provider: { type: "anthropic" } };
  return { started: spawnDetached(config, "unused.json", { timeoutMs, onProgress: (text) => progress.push(text) }), progress };
}

test("a build that outlasts the start limit is waited for, and its progress passed on", async (t) => {
  const { started, progress } = launch(
    t,
    `await report({ type: "building" }); await report({ type: "progress", text: "Fetching x" });
await wait(3500); await report({ type: "built" }); publish();`,
    2000,
  );
  assert.equal((await started).sessionId, "s");
  assert.deepEqual(progress, ["Fetching x"]);
});

for (const [when, script] of [
  ["without building", ""],
  ["after its build", 'await report({ type: "building" }); await report({ type: "built" });'],
] as const) {
  test(`a connector that never publishes a Session ${when} is given up on`, async (t) => {
    const { started } = launch(t, `${script} await wait(6000);`, 1500);
    await assert.rejects(started, /did not start within 2s/);
  });
}

test("a connector that dies while building is noticed at once", async (t) => {
  const { started } = launch(t, 'await report({ type: "building" }); process.exit(1);', 60_000);
  await assert.rejects(started, /exited before it had a session/);
});

/** Runs the real CLI on a throwaway machine, with a scripted Harness and a relay on localhost. */
async function machine(t: TestContext) {
  const root = folder(t);
  const projectDir = join(root, "project");
  mkdirSync(projectDir);
  const events: EventInput[] = [];
  const requests: string[] = [];
  let relayBaseUrl = "";
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    requests.push(`${req.method} ${req.url}`);
    if (req.url!.endsWith("/events")) events.push(...(JSON.parse(Buffer.concat(chunks).toString()) as { events: EventInput[] }).events);
    if (req.url!.includes("/commands")) return res.end(JSON.stringify({ commands: [] }));
    res.end(JSON.stringify({ session_id: "sess-1", secret: "k", phone_url: `${relayBaseUrl}/?s=sess-1&k=k`, accepted: 1 }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  relayBaseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const entry = putCli(join(root, "rc-agent.mjs"));
  const configPath = join(root, "config.json");
  const writeDeclaration = (harnessSetup: object) =>
    writeFileSync(configPath, JSON.stringify({ relayBaseUrl, connectorCredential: "ABCDEF123456", projectDir, harnessSetup, provider: { type: "anthropic" } }));
  writeDeclaration({});
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    CRC_FAKE_HARNESS: "smoke",
  };
  const cli = (command: string) =>
    new Promise<{ code: number | null; output: string }>((resolve) => {
      const child = spawn(process.execPath, [entry, command, "--config", configPath], { env, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.on("data", (chunk) => (output += chunk));
      child.on("close", (code) => resolve({ code, output }));
    });
  t.after(() => {
    const saved = statePath(projectDir, "claude");
    if (!existsSync(saved)) return;
    const { pid } = JSON.parse(readFileSync(saved, "utf8")) as { pid: number };
    if (isProcessAlive(pid)) process.kill(pid, "SIGKILL");
  });
  const declare = (skills: unknown[]) => writeDeclaration({ skills });
  return { root, cli, declare, events, requests };
}

test("rc-agent start shows what is fetched, and every reason a build failed", async (t) => {
  const m = await machine(t);
  const repo = join(m.root, "tools");
  mkdirSync(repo);
  writeFileSync(join(repo, "SKILL.md"), "Tidy up.");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@test", ...args], { cwd: repo, encoding: "utf8" }).trim();
  git("init", "--quiet");
  git("add", "-A");
  git("commit", "--quiet", "-m", "x");
  const sha = git("rev-parse", "HEAD");

  const missing = Array.from({ length: 30 }, (_, index) => ({ path: `gone-${index}` }));
  m.declare(missing);
  const first = await m.cli("start");
  assert.equal(first.code, 1);
  assert.match(first.output, /harnessSetup\.skills\[0\]: folder not found/);
  assert.match(first.output, /harnessSetup\.skills\[29\]: folder not found/);
  assert.deepEqual(m.requests, []);

  m.declare([{ git: repo, ref: sha }]);
  const good = await m.cli("start");
  assert.equal(good.code, 0, good.output);
  assert.ok(good.output.includes(`Fetching ${repo} at ${sha.slice(0, 12)}`), good.output);
  assert.match(good.output, /\?s=sess-1&k=k/);

  assert.match((await m.cli("stop")).output, /Connector stopped/);
  m.events.length = 0;
  m.declare(missing);
  const resumed = await m.cli("start");
  assert.equal(resumed.code, 1);
  assert.match(resumed.output, /harnessSetup\.skills\[29\]: folder not found/);
  const deadline = Date.now() + 20_000;
  while (m.events.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(m.events.map((e) => e.type), ["error"]);
  assert.match(m.events[0].text!, /harnessSetup\.skills\[0\]: folder not found/);
});
