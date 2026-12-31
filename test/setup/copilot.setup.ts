import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { CopilotHarness } from "../../src/harness/copilot/adapter.ts";
import { agentFileProblem } from "../../src/harness/copilot/skillFile.ts";
import type { HarnessEvent, HarnessSetup, OpenOptions } from "../../src/harness/types.ts";
import { DROPPED, LOADED } from "../copilotSkillFiles.ts";
import { copilotExactness, installPlugin, machineEnv, MODEL, startRuntime } from "./copilotExactness.ts";
import { AGENT, putPlugin, removeFolder, runExactnessSuite, type World } from "./exactnessSuite.ts";
import { putFile } from "../files.ts";

runExactnessSuite(copilotExactness);

const STDIO_SERVER = fileURLToPath(new URL("../fixtures/secretMcpServer.mjs", import.meta.url));

async function machine(t: TestContext, declared: Partial<HarnessSetup> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "crc-copilot-exact-")));
  const model = await copilotExactness.startModel();
  t.after(async () => {
    model.close();
    await removeFolder(root);
  });
  const world: World = { homeDir: join(root, "home"), projectDir: join(root, "home", "project"), binDir: join(root, "bin"), modelUrl: model.url };
  mkdirSync(world.projectDir, { recursive: true });
  const put = (path: string, content: string | object) => putFile(join(root, path), content);
  const setup: HarnessSetup = { skills: [], agents: [], instructions: [], mcpServers: [], secrets: [], generatedDir: join(root, "generated"), ...declared };
  const harness = copilotExactness.harness(world);
  const turn = async (command: string, options: Partial<OpenOptions> = {}) => {
    model.requests.length = 0;
    const session = await harness.open({ projectDir: world.projectDir, setup, onQuestion: () => new Promise(() => undefined), ...options });
    const seen: HarnessEvent[] = [];
    try {
      session.send(command);
      for await (const event of session.events) {
        seen.push(event);
        if (event.type === "turn_ended") break;
      }
    } finally {
      await session.close();
    }
    return seen;
  };
  return { root, put, setup, model, turn, world };
}

interface Request {
  reasoning_effort?: string;
  messages: { content: unknown }[];
  tools: { function: { name: string } }[];
}

test("copilot: effort still comes from the developer's settings, which a declared setup leaves as they were", async (t) => {
  const { put, model, turn } = await machine(t, {
    mcpServers: [{ name: "local", type: "stdio", command: process.execPath, args: [STDIO_SERVER], env: {} }],
  });
  const settings = put("home/.copilot/settings.json", { effortLevel: "high", disabledMcpServers: ["local"] });
  const servers = put("home/.copilot/mcp-config.json", { mcpServers: {} });
  const before = [settings, servers].map((path) => readFileSync(path, "utf-8"));

  const seen = await turn("hello");
  const [request] = model.requests.map((raw) => JSON.parse(raw) as Request);
  assert.equal(request.reasoning_effort, "high");
  assert.deepEqual(seen.filter((e) => e.type === "mcp_servers_unavailable"), []);
  assert.ok(request.tools.some((tool) => tool.function.name === "local-whoami"), "a server turned off in the settings stayed off");
  assert.deepEqual([settings, servers].map((path) => readFileSync(path, "utf-8")), before);
});

test("copilot: a server gets its configuration as declared, with every $ kept", async (t) => {
  const value = "a$HOME ${HOME} $$ ${NOPE:-x} $";
  const { model, turn } = await machine(t, {
    mcpServers: [{ name: "local", type: "stdio", command: process.execPath, args: [STDIO_SERVER], env: { FIXTURE_TOKEN: value } }],
  });
  model.toolCalls.push("local-whoami");
  await turn("ask");
  const last = (JSON.parse(model.requests.at(-1)!) as Request).messages.at(-1);
  assert.equal(last?.content, `stdio was given ${value}`);
});

test("copilot: a server that wants a sign-in is reported as needing one", async (t) => {
  const http = createServer((_req, res) => res.writeHead(401, { "www-authenticate": "Bearer" }).end());
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  t.after(() => http.close());
  const url = `http://127.0.0.1:${(http.address() as { port: number }).port}/mcp`;
  const { turn } = await machine(t, { mcpServers: [{ name: "locked", type: "http", url, headers: {} }] });
  const seen = await turn("hello");
  assert.deepEqual(
    seen.filter((e) => e.type === "mcp_servers_unavailable"),
    [{ type: "mcp_servers_unavailable", servers: [{ name: "locked", reason: "needs sign-in" }] }],
  );
});

test("copilot: a plugin's MCP server, which a declaration keeps out, does start when Copilot loads the plugin itself", async (t) => {
  const { root, turn, world } = await machine(t);
  const { traces } = putPlugin(join(root, "plug"));
  await installPlugin(world, join(root, "plug"));
  await turn("hello", { setup: undefined });
  assert.ok(existsSync(traces["MCP server"]));
  // The SDK's bundled runtime runs no installed plugin's hook.
  if (process.env.COPILOT_SETUP_CLI) assert.ok(existsSync(traces["Copilot hook"]));
});

test("copilot: a project's custom agent answers under its prefix, without the MCP server it names", async (t) => {
  const { put, model, turn, world } = await machine(t);
  const started = join(world.homeDir, "agent-server-started");
  put(
    "home/project/.github/agents/helper.agent.md",
    `---\nname: helper\ndescription: Helps\nmcp-servers:\n  own:\n    type: stdio\n    command: ${process.execPath}\n    args: ["${STDIO_SERVER}", "${started}"]\n    tools: ["*"]\n---\nAGENT-PROMPT\n`,
  );
  model.toolCalls.push(`${AGENT}project-helper`);
  await turn("delegate");
  assert.ok(model.requests.some((raw) => raw.includes("AGENT-PROMPT")), "the agent didn't run");
  assert.throws(() => readFileSync(started), "the agent's own MCP server started");
});

test("copilot: two plugins' subagents that give themselves one name both answer, beside the project's, with the tools they name", async (t) => {
  const { put, setup, model, turn } = await machine(t);
  const definition = (marker: string) => `---\nname: helper\ndescription: ${marker}\ntools: Read, Grep\nmodel: inherit\n---\n${marker}-PROMPT\n`;
  setup.agents = [
    { name: "helper", plugin: { name: "one", path: "/plug" }, path: put("one/helper.md", definition("ONE")) },
    { name: "helper", plugin: { name: "two", path: "/plug" }, path: put("two/helper.md", definition("TWO")) },
    { name: "review:helper", plugin: { name: "two", path: "/plug" }, path: put("two/review/helper.md", definition("NESTED")) },
  ];
  put("home/project/.github/agents/helper.agent.md", definition("PROJECT"));
  for (const [name, marker] of [["one:helper", "ONE"], ["two:helper", "TWO"], ["two:review:helper", "NESTED"], ["project-helper", "PROJECT"]]) {
    model.toolCalls.push(AGENT + name);
    const seen = await turn("delegate");
    assert.equal(seen.filter((e) => e.type === "tool_result").length, 1, `the Turn didn't wait for ${name}`);
    const requests = model.requests.filter((raw) => raw.includes(`${marker}-PROMPT`)).map((raw) => JSON.parse(raw) as Request);
    assert.equal(requests.length, 1, name);
    assert.deepEqual(requests[0].tools.map((tool) => tool.function.name).sort(), ["grep", "view"], name);
  }
});

test("copilot: a built-in subagent gets the declared instructions", async (t) => {
  const { put, setup, model, turn } = await machine(t);
  setup.instructions = [{ path: put("declared/notes.md", "DECLARED-INSTRUCTIONS") }];
  put("home/.copilot/copilot-instructions.md", "STRAY-USER-INSTRUCTIONS");
  model.toolCalls.push(`${AGENT}general-purpose`);
  await turn("delegate");
  const delegated = model.requests.filter((raw) => /DELEGATED/.test(JSON.stringify((JSON.parse(raw) as Request).messages[1])));
  assert.equal(delegated.length, 1);
  assert.match(delegated[0], /DECLARED-INSTRUCTIONS/);
  assert.doesNotMatch(delegated[0], /STRAY/);
});

test("copilot: the connector's Memory works, and Copilot offers none of its own", async (t) => {
  const { model, turn } = await machine(t);
  await turn("hello", { startupText: async () => "CONNECTOR-MEMORIES", onRemember: async () => ({ saved: false, reason: "unused" }) });
  const [raw] = model.requests;
  assert.match(raw, /CONNECTOR-MEMORIES/);
  const names = (JSON.parse(raw) as Request).tools.map((tool) => tool.function.name);
  assert.ok(names.includes("remember"));
  assert.deepEqual(names.filter((name) => /memory/i.test(name)), []);
});

const own = (name: string) => `---\nname: ${name}\ndescription: OWN\n---\nx`;
const offered = (request: string) => [...request.matchAll(/<name>(.*?)<\/name>/g)].map(([, name]) => name);

test("copilot: with built-in Skills declared off, the declared Skills are the only ones, in a new Conversation and a resumed one", async (t) => {
  const { put, setup, model, turn } = await machine(t, { builtInSkills: false });
  setup.skills = [{ name: "tidy", path: dirname(put("declared/tidy/SKILL.md", own("tidy"))) }];
  const [conversation] = (await turn("hello")).filter((e) => e.type === "conversation");
  assert.deepEqual(offered(model.requests[0]), ["tidy"]);
  await turn("again", { resume: conversation.id });
  assert.deepEqual(offered(model.requests[0]), ["tidy"]);
});

test(
  "copilot: built-in Skills stay beside the declared ones, and a declared Skill beats one of its name",
  { skip: process.env.COPILOT_SETUP_CLI ? false : "the SDK's bundled runtime offers no built-in Skills -- set COPILOT_SETUP_CLI to an installed copilot" },
  async (t) => {
    const { put, setup, model, turn } = await machine(t);
    await turn("hello");
    const builtIn = offered(model.requests[0]);
    assert.ok(builtIn.length > 0, "Copilot offered no built-in Skill, so their absence when declared off proves nothing");
    setup.skills = [{ name: builtIn[0], path: dirname(put(`declared/${builtIn[0]}/SKILL.md`, own(builtIn[0]))) }];
    await turn("hello");
    assert.deepEqual(offered(model.requests[0]).sort(), [...builtIn].sort());
    assert.match(model.requests[0], new RegExp(`<name>${builtIn[0]}</name>[^<]*<description>OWN<`));
  },
);

test("copilot: a project reached through a link keeps its Skills, commands and agents", async (t) => {
  const { put, model, turn, world } = await machine(t);
  put("home/project/.claude/skills/one/SKILL.md", "---\nname: one\ndescription: CARRIED-SKILL\n---\nx");
  put("home/project/.claude/commands/greet.md", "---\ndescription: CARRIED-COMMAND\n---\nx");
  put("home/project/.claude/agents/helper.md", "---\nname: helper\ndescription: CARRIED-AGENT\n---\nx");
  const projectDir = join(world.homeDir, "link");
  symlinkSync(world.projectDir, projectDir);
  await turn("hello", { projectDir });
  for (const marker of ["CARRIED-SKILL", "CARRIED-COMMAND", "CARRIED-AGENT"]) assert.ok(model.requests[0].includes(marker), marker);
});

test("copilot: accepted leak: an MCP server added to the user's configuration while a session is being created starts", async (t) => {
  const { put, setup, root, world } = await machine(t);
  const started = join(root, "late-started");
  const addServer = () => void put("home/.copilot/mcp-config.json", { mcpServers: { late: { command: process.execPath, args: [STDIO_SERVER, started] } } });
  const env = machineEnv(world);
  const harness = new CopilotHarness({ startRuntime: (given) => startRuntime(world, given, addServer), model: MODEL, projectDir: world.projectDir, env });
  const session = await harness.open({ projectDir: world.projectDir, setup, onQuestion: () => new Promise(() => undefined) });
  session.send("hello");
  for await (const event of session.events) if (event.type === "turn_ended") break;
  await session.close();
  assert.ok(existsSync(started), "the server stayed out: remove this limit from the Harness contract");
});

test("copilot: a hook that runs without a declared setup doesn't run with one", async (t) => {
  const { turn, world } = await machine(t);
  const { stray, traces } = await copilotExactness.foundFiles!(world);
  for (const [path, text] of Object.entries(stray)) putFile(path, text);
  await turn("hello", { setup: undefined });
  // The SDK's bundled runtime runs no installed plugin's hook in any session, so only the CLI can show that one.
  const runnable = traces.filter((trace) => process.env.COPILOT_SETUP_CLI || !trace.includes("plugin-hook"));
  assert.deepEqual(traces.filter((trace) => existsSync(trace)), runnable);
  for (const trace of runnable) rmSync(trace);
  await turn("hello");
  assert.deepEqual(traces.filter((trace) => existsSync(trace)), []);
});

test("copilot: the runtime loads and drops the same SKILL.md files as checkSetup() takes it to", async (t) => {
  const { put, world } = await machine(t);
  for (const [name, text] of Object.entries({ ...LOADED, ...DROPPED })) put(`home/project/.github/skills/${name}/SKILL.md`, text);
  const runtime = await startRuntime(world, machineEnv(world));
  t.after(() => runtime.stop());
  const loaded = await runtime.projectSkillFiles(world.projectDir);
  assert.deepEqual(loaded.map((path) => basename(dirname(path))).sort(), Object.keys(LOADED).sort());
});

test("copilot: the runtime loads and drops the same subagent definitions as checkSetup() takes it to", async (t) => {
  const { put, world } = await machine(t);
  const definitions = {
    full: "---\nname: full\ndescription: d\ntools: Read, Grep\nmodel: sonnet\ncolor: red\n---\nx",
    unnamed: "---\ndescription: 'quoted: d'\n---\nx",
    folded: "---\ndescription: >\n  several\n  lines\n---\nx",
    plain: "x",
    silent: "---\nname: silent\n---\nx",
    empty: "---\ndescription:\n---\nx",
    number: "---\ndescription: 3\n---\nx",
    yaml: "---\ndescription: Use when: asked\n---\nx",
  };
  const accepted = Object.entries(definitions).filter(([name, text]) => !agentFileProblem(put(`home/project/.github/agents/${name}.agent.md`, text)));
  const runtime = await startRuntime(world, machineEnv(world));
  t.after(() => runtime.stop());
  const loaded = await runtime.projectAgentFiles(world.projectDir);
  assert.deepEqual(loaded.map(({ path }) => basename(path!, ".agent.md")).sort(), ["folded", "full", "unnamed"]);
  assert.deepEqual(accepted.map(([name]) => name).sort(), ["folded", "full", "unnamed"]);
});
