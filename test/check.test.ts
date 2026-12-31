import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";

import type { ConnectorConfig } from "../src/config.ts";
import { FakeHarness } from "../src/harness/fakeHarness.ts";
import type { Harness, HarnessKind, SetupProblem } from "../src/harness/types.ts";
import { startHttpMcpServer } from "./setup/httpMcpServer.ts";
import { putCli, putFile } from "./files.ts";

// The state directory is fixed under HOME when the module loads.
const home = realpathSync(mkdtempSync(join(tmpdir(), "crc-check-home-")));
process.env.HOME = home;
after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
const { check } = await import("../src/cli/check.ts");
const { writeState, readState, repositoryCacheDir } = await import("../src/state.ts");

const SECRET = "hunter2-very-secret";
process.env.CHECK_TOKEN = SECRET;

const fixture = (name: string) => fileURLToPath(new URL(`fixtures/${name}`, import.meta.url));

function machine(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "crc-check-")));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const put = (path: string, content: string | object) => putFile(join(root, path), content);
  const projectDir = join(root, "project");
  mkdirSync(projectDir);
  const calls: string[] = [];
  const run = async (declaration: unknown, options: { harness?: HarnessKind; unsupported?: SetupProblem[]; mcpTimeoutMs?: number } = {}) => {
    const { harness = "claude" } = options;
    const harnessSetupIn =
      declaration === undefined
        ? undefined
        : put("setup.json", typeof declaration === "string" ? declaration : JSON.stringify({ harnessSetup: declaration }));
    const config = {
      connectorCredential: "c",
      projectDir,
      harness,
      provider: { type: harness === "copilot" ? "copilot" : "anthropic" },
      ...(harnessSetupIn ? { harnessSetupIn } : {}),
    } as ConnectorConfig;
    const lines: string[] = [];
    const ok = await check(config, {
      mcpTimeoutMs: options.mcpTimeoutMs,
      print: (text) => void lines.push(text),
      createHarness: (): Harness => ({
        kind: harness,
        capabilities: { steer: false, memory: false },
        verify: async () => void calls.push(`verify ${harness}`),
        checkSetup: () => {
          calls.push(`check ${harness}`);
          return new FakeHarness({ unsupportedSetup: options.unsupported, handlerFor: () => async () => undefined }).checkSetup();
        },
        open: async () => {
          calls.push(`open ${harness}`);
          throw new Error("opened");
        },
      }),
    });
    return { ok, output: lines.join("\n") };
  };
  return { root, put, projectDir, calls, run };
}

async function listen(t: TestContext, handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

function about(output: string, label: string): string {
  return new RegExp(`^${label}\\n(?:(?: .*)?(?:\\n|$))*`, "m").exec(output)?.[0] ?? "";
}

test("the declared items are listed with their sources, and nothing but the download cache is written", async (t) => {
  const m = machine(t);
  const skill = dirname(m.put("tidy/SKILL.md", "Tidy up."));
  const notes = m.put("notes.md", "Notes.");
  const repo = dirname(m.put("tools/SKILL.md", "Tools."));
  m.put("tools/docs/A.md", "A");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@test", ...args], { cwd: repo, encoding: "utf8" }).trim();
  git("init", "--quiet");
  git("add", "-A");
  git("commit", "--quiet", "-m", "x");
  const sha = git("rev-parse", "HEAD");
  writeState({ version: 1, sessionId: "s", secret: "k", projectDir: m.projectDir, harness: "claude", pid: 1, startedAt: "", updatedAt: "", relayBaseUrl: "", phoneUrl: "" });
  const running = readState(m.projectDir, "claude");
  const stateDir = dirname(repositoryCacheDir());
  const before = readdirSync(stateDir);

  const { ok, output } = await m.run(
    { skills: [{ path: "tidy" }, { git: repo, ref: sha }], instructions: [{ path: "notes.md" }, { git: repo, ref: sha, dir: "docs/A.md" }] },
    { harness: "pi" },
  );

  assert.equal(ok, true, output);
  assert.ok(about(output, "Pi").includes(`tidy: ${skill}\n`), output);
  assert.ok(about(output, "Pi").includes(`tools: ${repo} at ${sha}`), output);
  assert.ok(about(output, "Pi").includes(notes), output);
  assert.ok(about(output, "Pi").includes(`docs/A.md in ${repo} at ${sha}`), output);
  assert.doesNotMatch(output, /^(Claude|Copilot)$/m);
  assert.deepEqual(m.calls, ["check pi"]);
  assert.deepEqual(readdirSync(stateDir).sort(), [...before, "repositories"].sort());
  assert.deepEqual(readState(m.projectDir, "claude"), running);
  assert.deepEqual(readdirSync(m.projectDir), []);
});

test("a plugin's Skills and subagents are listed with the plugin and their source, and its problems too", async (t) => {
  const m = machine(t);
  const definition = (name: string) => `---\nname: ${name}\ndescription: d\n---\nx`;
  m.put("plug/.claude-plugin/plugin.json", { name: "plug", skills: ["./deep/tdd"] });
  const skill = dirname(m.put("plug/deep/tdd/SKILL.md", definition("tdd")));
  m.put("plug/skills/left-out/SKILL.md", definition("left-out"));
  const agent = m.put("plug/agents/helper.md", definition("helper"));
  for (const harness of ["claude", "copilot", "pi"] as const) {
    const { ok, output } = await m.run({ plugins: [{ path: "plug" }] }, { harness });
    assert.equal(ok, true, output);
    assert.ok(output.includes(`tdd (plugin plug): ${skill}`), output);
    if (harness === "pi") assert.doesNotMatch(output, /Subagents|helper/);
    else assert.match(output, new RegExp(`Subagents\n +plug:helper: ${agent}`));
    assert.doesNotMatch(output, /left-out/);
  }

  m.put("plug/.claude-plugin/plugin.json", { name: "plug", skills: ["./gone", "./lost"] });
  const broken = await m.run({ plugins: [{ path: "plug" }] });
  assert.equal(broken.ok, false);
  assert.match(broken.output, /harnessSetup\.plugins\[0\]: .*'\.\/gone'[^]*harnessSetup\.plugins\[0\]: .*'\.\/lost'/);
});

test("every failure is listed, from the builder and the Harness alike", async (t) => {
  const m = machine(t);
  const built = await m.run({ skills: [{ path: "gone" }, { path: "lost" }] });
  assert.equal(built.ok, false);
  assert.match(about(built.output, "Claude"), /harnessSetup\.skills\[0\]: folder not found[^]*harnessSetup\.skills\[1\]: folder not found/);
  const refused = await m.run({}, { harness: "copilot", unsupported: [{ item: "Skill 'x'", reason: "no Skills here" }] });
  assert.equal(refused.ok, false);
  assert.match(about(refused.output, "Copilot"), /Skill 'x': no Skills here/);
  assert.match(about((await m.run({}, { harness: "pi" })).output, "Pi"), /nothing declared/i);
});

test("a repository that several items come from is tried once", async (t) => {
  const m = machine(t);
  const source = { git: join(m.root, "nowhere"), ref: "0".repeat(40) };
  const { ok, output } = await m.run({ skills: [source, { ...source, dir: "x" }] });
  assert.equal(ok, false);
  assert.equal(output.match(/Fetching/g)?.length, 1, output);
  assert.equal(output.match(/git fetch failed/g)?.length, 2, output);
});

test("a config file that can't be read is reported, and the Harness isn't asked", async (t) => {
  const m = machine(t);
  for (const text of ["{ nope", "[]"]) {
    const { ok, output } = await m.run(text);
    assert.equal(ok, false);
    assert.equal(output.split(join(m.root, "setup.json")).length, 2, output);
  }
  assert.deepEqual(m.calls, []);
});

test("with no Harness setup configured, it says so and passes", async (t) => {
  const { ok, output } = await machine(t).run(undefined);
  assert.equal(ok, true);
  assert.match(output, /declares? nothing|nothing is declared/i);
  assert.match(output, /whatever it finds/);
});

test("MCP servers are reported as connected with a tool count, whatever they are reached by", async (t) => {
  const m = machine(t);
  const http = await startHttpMcpServer(() => undefined);
  t.after(() => http.close());
  const authorizations: unknown[] = [];
  const open = new Map<string, SSEServerTransport>();
  const sse = await listen(t, (req, res) => {
    authorizations.push(req.headers.authorization);
    if (req.method === "GET") {
      const transport = new SSEServerTransport("/messages", res);
      open.set(transport.sessionId, transport);
      const server = new McpServer({ name: "old", version: "1.0.0" });
      server.registerTool("a", {}, async () => ({ content: [] }));
      server.registerTool("b", {}, async () => ({ content: [] }));
      void server.connect(transport);
    } else {
      void open.get(new URL(req.url!, "http://x").searchParams.get("sessionId")!)!.handlePostMessage(req, res);
    }
  });
  const started = join(m.root, "started");
  const headers = { Authorization: "Bearer ${CHECK_TOKEN}" };
  const { ok, output } = await m.run({
    mcpServers: {
      local: { type: "stdio", command: process.execPath, args: [fixture("stubMcpServer.mjs"), started] },
      remote: { type: "http", url: http.url, headers },
      old: { type: "sse", url: `${sse}/sse`, headers },
    },
  });
  assert.equal(ok, true, output);
  assert.match(about(output, "Claude"), /local: .*\n +connected, 1 tool$/m);
  assert.match(about(output, "Claude"), /remote: .*\n +connected, 1 tool$/m);
  assert.match(about(output, "Claude"), /old: .*\n +connected, 2 tools$/m);
  assert.deepEqual([...new Set(authorizations)], [`Bearer ${SECRET}`]);
  assert.ok(!output.includes(SECRET), output);
  assert.throws(() => process.kill(Number(readFileSync(started, "utf8")), 0), "the server was left running");
});

test("an MCP server that fails is a warning with the reason, and no secret is shown", async (t) => {
  const m = machine(t);
  const signIn = await listen(t, (_, res) => res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end());
  const echo = await listen(t, (req, res) => res.writeHead(500).end(`bad ${req.headers.authorization} ${"x".repeat(5000)}`));
  const silent = await listen(t, () => undefined);
  const gone = createServer();
  await new Promise<void>((resolve) => gone.listen(0, "127.0.0.1", resolve));
  const { port } = gone.address() as { port: number };
  await new Promise((resolve) => gone.close(resolve));
  const pid = join(m.root, "pid");
  m.put("hang.mjs", `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(pid)}, String(process.pid)); setInterval(() => {}, 1000);`);
  const headers = { Authorization: "Bearer ${CHECK_TOKEN}" };
  const node = (...args: string[]) => ({ type: "stdio", command: process.execPath, args, env: { TOKEN: "${CHECK_TOKEN}" } });
  const { ok, output } = await m.run(
    {
        mcpServers: {
          signIn: { type: "http", url: signIn },
          signInOld: { type: "sse", url: signIn },
          echo: { type: "http", url: echo, headers },
          silent: { type: "http", url: silent },
          refused: { type: "http", url: `http://127.0.0.1:${port}/mcp?key=in-the-query` },
          userinfo: { type: "http", url: `http://me:in-the-url@127.0.0.1:${port}/` },
          crash: node("-e", "console.error('no database for ' + process.env.TOKEN); process.exit(3)"),
          hang: node(join(m.root, "hang.mjs")),
        },
    },
    { mcpTimeoutMs: 3000 },
  );
  assert.equal(ok, true, output);
  const reason = (name: string) => new RegExp(`^ +${name}: .*\\n +(.*)$`, "m").exec(output)?.[1] ?? "";
  assert.match(reason("signIn"), /^failed: .*401.*sign-in/);
  assert.match(reason("signInOld"), /^failed: .*401.*sign-in/);
  assert.doesNotMatch(output, /login/);
  assert.match(reason("echo"), /^failed: .*bad Bearer \*\*\*/);
  assert.ok(reason("echo").length < 500);
  assert.match(reason("silent"), /^failed: no answer within 3s/);
  assert.match(reason("refused"), /^failed: .*ECONNREFUSED/);
  assert.match(reason("userinfo"), /^failed: /);
  assert.doesNotMatch(output, /in-the-(url|query)/);
  assert.match(reason("crash"), /^failed: .*no database for \*\*\*/);
  assert.match(reason("hang"), /^failed: no answer within 3s/);
  assert.ok(!output.includes(SECRET), output);
  assert.throws(() => process.kill(Number(readFileSync(pid, "utf8")), 0), "the server was left running");
});

test("the command exits non-zero for a build failure only, and takes no Harness", (t) => {
  const m = machine(t);
  const entry = putCli(join(m.root, "rc-agent.mjs"));
  const config = join(m.root, "config.json");
  const declare = (harnessSetup: object) =>
    m.put("config.json", JSON.stringify({ connectorCredential: "ABCDEF123456", projectDir: m.projectDir, harnessSetup, provider: { type: "copilot" } }));
  const cli = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [entry, ...args, "--config", config], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: home } });
    return { status, output: stdout + stderr };
  };

  declare({ mcpServers: { dead: { type: "stdio", command: process.execPath, args: ["-e", ""] } } });
  const warned = cli("check");
  assert.equal(warned.status, 0, warned.output);
  assert.match(warned.output, /failed: .*Connection closed/);

  declare({ skills: [{ path: "gone" }] });
  const broken = cli("check");
  assert.equal(broken.status, 1);
  assert.equal(broken.output.match(/harnessSetup\.skills\[0\]: folder not found/g)?.length, 1, broken.output);

  assert.match(cli("check", "--harness", "claude").output, /Unknown option '--harness'/);
});

test("whether what is built in is included is always shown, for the Harnesses that have it", async (t) => {
  const m = machine(t);
  const run = async (harness: HarnessKind, declaration: object) => (await m.run(declaration, { harness })).output;
  assert.match(await run("claude", {}), /nothing declared\n  Built-in Skills: included(?!\n  Built-in)/);
  assert.match(await run("copilot", { builtInSkills: false }), /nothing declared\n  Built-in Skills: left out\n  Built-in MCP servers: left out/);
  assert.doesNotMatch(await run("pi", {}), /Built-in/);
  assert.match(await run("copilot", { builtInMcpServers: true }), /Built-in Skills: included\n  Built-in MCP servers: included/);
});
