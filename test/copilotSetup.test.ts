import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { CopilotHarness } from "../src/harness/copilot/adapter.ts";
import { exactSessionConfig, serversToDisable, sdkSessionConfig } from "../src/harness/copilot/runtime.ts";
import { projectAgents } from "../src/harness/copilot/setup.ts";
import type { HarnessEvent, HarnessSetup, OpenOptions } from "../src/harness/types.ts";
import { FakeCopilotRuntime, simpleTurn } from "./copilotDoubles.ts";
import { DROPPED, LOADED } from "./copilotSkillFiles.ts";
import { putFile } from "./files.ts";

const HOOK = { sessionStart: [{ type: "command", bash: "true" }] };

function machine(t: TestContext, { repository = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "crc-copilot-setup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path: string, content: string | object) => putFile(join(root, path), content);
  const projectDir = join(root, "home", "project");
  mkdirSync(projectDir, { recursive: true });
  if (repository) execFileSync("git", ["init", "-q", projectDir]);
  const skill = dirname(put("declared/tidy/SKILL.md", "---\nname: tidy\ndescription: Tidies\n---\nTidy up.\n"));
  const setup: HarnessSetup = {
    skills: [{ name: "tidy", path: skill }],
    agents: [],
    instructions: [],
    mcpServers: [],
    secrets: [],
    generatedDir: join(root, "generated"),
  };
  const runtime = new FakeCopilotRuntime({ onSend: (s) => s.emit(simpleTurn()) });
  const started: NodeJS.ProcessEnv[] = [];
  const env: NodeJS.ProcessEnv = { HOME: join(root, "home") };
  const harness = new CopilotHarness({ startRuntime: async (given) => (started.push(given), runtime), model: "auto", projectDir, env });
  const open = (options: Partial<OpenOptions> = {}) => harness.open({ projectDir, setup, onQuestion: () => new Promise(() => undefined), ...options });
  return { root, put, projectDir, setup, runtime, started, env, harness, open };
}

test("CopilotHarness: a setup with nothing in the way is accepted, starting nothing", async (t) => {
  const { put, harness, setup, started } = machine(t);
  put("home/.copilot/settings.json", '// mine\n{ "effortLevel": "high", "url": "https://x/*", "hooks": { "sessionStart": [], }, }');
  put("home/.copilot/hooks/README.md", "nothing here");
  put("home/AGENTS.md", "out of reach of a repository");
  assert.deepEqual(await harness.checkSetup(setup), []);
  assert.deepEqual(started, []);
});

test("CopilotHarness: every user hook is refused, saying where it is", async (t) => {
  const { root, put, harness, setup, open, started, env } = machine(t);
  const files = [put("home/.copilot/hooks/a.json", { version: 1, hooks: HOOK }), put("home/.copilot/hooks/more/b.json", { version: 1, hooks: HOOK })];
  const settings = put("home/.copilot/settings.json", `// mine\n{ "hooks": ${JSON.stringify(HOOK)}, }`);
  const legacy = put("home/.copilot/config.json", { hooks: HOOK });
  const items = (await harness.checkSetup(setup)).map(({ item }) => item).sort();
  assert.deepEqual(items, [...files, `${settings}: hooks.sessionStart`, `${legacy}: hooks.sessionStart`].sort());
  await assert.rejects(open(), /hooks\/a\.json: Copilot would run this user hook/);
  assert.deepEqual(started, []);

  env.COPILOT_HOME = join(root, "elsewhere");
  assert.deepEqual(await harness.checkSetup(setup), []);
  const moved = put("elsewhere/hooks/c.json", {});
  assert.deepEqual((await harness.checkSetup(setup)).map(({ item }) => item), [moved]);
});

test("CopilotHarness: settings that can't be read are refused, since they could hold a hook", async (t) => {
  const { put, harness, setup } = machine(t);
  const settings = put("home/.copilot/settings.json", "{ nonsense");
  const [problem] = await harness.checkSetup(setup);
  assert.equal(problem.item, settings);
  assert.match(problem.reason, /can't be checked for user hooks/);
});

test("CopilotHarness: outside a repository, an instruction file above the project is refused", async (t) => {
  const { put, harness, setup } = machine(t, { repository: false });
  const above = [put("home/AGENTS.md", "x"), put("home/.claude/CLAUDE.md", "x")];
  put("home/project/AGENTS.md", "the project's own");
  const found = (await harness.checkSetup(setup)).filter(({ item }) => item.startsWith(dirname(above[0])));
  assert.deepEqual(found.map(({ item }) => item).sort(), above.sort());
  assert.match(found[0].reason, /git init/);
});

test("CopilotHarness: checkSetup() names every Skill that Copilot would drop, and no other, starting nothing", async (t) => {
  const { put, harness, setup, started } = machine(t);
  setup.skills = Object.entries({ ...LOADED, ...DROPPED }).map(([name, text]) => ({ name, path: dirname(put(`declared/${name}/SKILL.md`, text)) }));
  const problems = await harness.checkSetup(setup);
  assert.deepEqual(problems.map(({ item }) => item), Object.keys(DROPPED).map((name) => `Skill '${name}'`));
  const reason = (name: string) => problems.find(({ item }) => item === `Skill '${name}'`)?.reason;
  assert.equal(reason("long-description"), "Copilot won't load it, because its 'description' is over 1024 characters");
  assert.match(reason("colon-in-text")!, /isn't valid YAML/);
  assert.deepEqual(started, []);
});

test("CopilotHarness: a Skill only the runtime knows it won't load is refused by verify()", async (t) => {
  const { harness, setup, runtime } = machine(t);
  runtime.unloadableSkills = ["tidy"];
  await assert.rejects(harness.verify(setup), /Skill 'tidy': Copilot won't load/);
  assert.equal(runtime.stopped, true, "a runtime was left running");
});

test("CopilotHarness: a plugin's Skill or subagent that Copilot would drop is refused by checkSetup(), under the plugin's name", async (t) => {
  const { put, harness, setup, started } = machine(t);
  const agent = (name: string, text: string) => ({ name, plugin: { name: "plug", path: "/plug" }, path: put(`plug/${name}.md`, text) });
  setup.skills = [{ name: "bad", plugin: { name: "plug", path: "/plug" }, path: dirname(put("plug/bad/SKILL.md", "No frontmatter.")) }];
  setup.agents = [
    agent("good", "---\nname: good\ndescription: Helps\ntools: Read, Bash\n---\nHelp."),
    agent("yaml", "---\ndescription: Use when: asked\n---\nHelp."),
    agent("empty", "---\ndescription:\n---\nHelp."),
    agent("number", "---\ndescription: 3\n---\nHelp."),
  ];
  assert.deepEqual((await harness.checkSetup(setup)).map(({ item }) => item), [
    "Skill 'bad' of plugin 'plug'",
    "subagent 'plug:yaml'",
    "subagent 'plug:empty'",
    "subagent 'plug:number'",
  ]);
  assert.deepEqual(started, []);
});

test("CopilotHarness: a subagent only the runtime knows it won't load is refused by verify()", async (t) => {
  const { put, harness, setup, runtime } = machine(t);
  setup.agents = [{ name: "review:helper", plugin: { name: "plug", path: "/plug" }, path: put("plug/helper.md", "---\ndescription: Helps\n---\nHelp.") }];
  await harness.verify(setup);
  runtime.unloadableAgents = ["helper"];
  await assert.rejects(harness.verify(setup), /subagent 'plug:review:helper': Copilot won't load its definition/);
});

test("CopilotHarness: servers that didn't connect are reported once, before the first Turn", async (t) => {
  const { setup, runtime, open } = machine(t);
  setup.mcpServers = ["good", "gone"].map((name) => ({ name, type: "http", url: "http://127.0.0.1:9/", headers: {} }));
  runtime.unavailable = { gone: "refused" };
  const session = await open();
  session.send("hello");
  const seen: HarnessEvent[] = [];
  for await (const event of session.events) {
    seen.push(event);
    if (event.type === "turn_ended") break;
  }
  await session.close();
  const reports = seen.filter((e) => e.type === "mcp_servers_unavailable");
  assert.deepEqual(reports, [{ type: "mcp_servers_unavailable", servers: [{ name: "gone", reason: "refused" }] }]);
  assert.ok(seen.indexOf(reports[0]) < seen.findIndex((e) => e.type === "turn_started"));
});

/** A session opened while its one declared server is still connecting. */
async function connecting(t: TestContext) {
  const { setup, runtime, open } = machine(t);
  setup.mcpServers = [{ name: "slow", type: "http", url: "http://127.0.0.1:9/", headers: {} }];
  let resolve!: () => void;
  let reject!: (e: Error) => void;
  runtime.serversGate = new Promise<void>((...settle) => ([resolve, reject] = settle));
  const session = await open();
  const seen: HarnessEvent[] = [];
  const ended = (async () => {
    for await (const event of session.events) seen.push(event);
  })();
  const finish = async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    await session.close();
    await ended;
    return seen.filter((e) => e.type === "mcp_servers_unavailable" || e.type === "turn_started" || e.type === "turn_ended");
  };
  return { session, runtime, gate: { resolve, reject }, finish };
}

test("CopilotHarness: a server that hangs doesn't hold up open(), and is reported once it fails, before the waiting Command runs", async (t) => {
  const { session, runtime, gate, finish } = await connecting(t);
  session.send("hello");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(runtime.session.sent, []);
  runtime.session.unavailable = { slow: "timed out" };
  gate.resolve();
  const events = await finish();
  assert.deepEqual(events.map((e) => e.type), ["mcp_servers_unavailable", "turn_started", "turn_ended"]);
  assert.deepEqual(runtime.session.sent, ["hello"]);
});

test("CopilotHarness: a Stop drops a Command waiting for the servers", async (t) => {
  const { session, runtime, gate, finish } = await connecting(t);
  session.send("hello");
  session.stop();
  gate.resolve();
  const events = await finish();
  assert.deepEqual(events.map((e) => (e.type === "turn_ended" ? e.outcome : e.type)), ["turn_started", "stopped"]);
  assert.deepEqual(runtime.session.sent, []);
});

test("CopilotHarness: a session whose setup can't be finished runs no Command, and says why", async (t) => {
  const { session, runtime, gate, finish } = await connecting(t);
  t.mock.method(console, "error", () => undefined);
  session.send("before");
  gate.reject(new Error("options refused"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  session.send("after");
  const ends = (await finish()).flatMap((e) => (e.type === "turn_ended" ? [[e.outcome, e.errors?.join()]] : []));
  assert.deepEqual(ends.map(([outcome]) => outcome), ["error", "error"]);
  for (const [, errors] of ends) assert.match(errors!, /options refused/);
  assert.deepEqual(runtime.session.sent, []);
});

test("CopilotHarness: the declared Skills come first, then the project's up to the root of its Worktree", async (t) => {
  const { put, projectDir, setup, runtime, open } = machine(t);
  const inner = join(projectDir, "packages", "one");
  mkdirSync(inner, { recursive: true });
  put("home/project/packages/one/.claude/skills/a/SKILL.md", "x");
  put("home/project/.github/skills/b/SKILL.md", "x");
  put("home/.claude/skills/c/SKILL.md", "x");
  put("home/project/.claude/commands/greet.md", "outer");
  put("home/project/.claude/commands/folded.md", "---\nname: Two\n  Lines\ndescription: d\n---\nfolded");
  put("home/project/packages/one/.claude/commands/greet.md", "inner");
  mkdirSync(setup.generatedDir);
  writeFileSync(join(setup.generatedDir, "stale"), "");

  await (await open({ projectDir: inner })).close();
  const { exact } = runtime.session.options;
  assert.ok(exact);
  const [declared, ...project] = exact.skillDirectories;
  assert.equal(declared, setup.skills[0].path);
  assert.deepEqual(project, [join(inner, ".claude", "skills"), join(projectDir, ".github", "skills"), project.at(-1)]);
  assert.match(readFileSync(join(project.at(-1)!, "project-greet", "SKILL.md"), "utf-8"), /^---\nname: "project-greet"\n[^]*---\ninner$/);
  assert.match(readFileSync(join(project.at(-1)!, "project-folded", "SKILL.md"), "utf-8"), /^---\nname: "project-folded"\ndescription: d\n---\nfolded$/);
  assert.equal(existsSync(join(setup.generatedDir, "stale")), false);
});

test("CopilotHarness: a declared Skill that doesn't name itself goes by the name it was declared under", async (t) => {
  const { put, setup, runtime, open } = machine(t);
  setup.skills = [{ name: "nameless", path: dirname(put("declared/0123abcd/SKILL.md", "---\ndescription: d\n---\nx")) }];
  await (await open()).close();
  assert.equal(basename(runtime.session.options.exact!.skillDirectories[0]), "nameless");
});

test("a project's agents are prefixed and lose the servers they name, and agents from elsewhere are left out", (t) => {
  const { root, put, projectDir } = machine(t);
  const path = put("home/project/.github/agents/helper.agent.md", "---\nname: helper\ndescription: Helps\n---\nHelp out.\n");
  const agent = { name: "helper", description: "Helps", tools: ["view"], mcpServers: { own: { command: "x" } } };
  const elsewhere = { ...agent, path: put("home/.copilot/agents/x.agent.md", "x") };
  assert.deepEqual(projectAgents([{ ...agent, path }, elsewhere, { ...agent, path: join(root, "home/.github/agents/y.md") }], [projectDir]), [
    { name: "project-helper", description: "Helps", prompt: "Help out.", tools: ["view"] },
  ]);
});

test("an exact session turns off discovery, file hooks and Copilot's memory, and keeps effort and context tier", () => {
  const exact = { declaredDir: "/d", skillDirectories: ["/d/s"], mcpServers: {}, builtInSkills: true, builtInMcpServers: false, declaredAgents: [], projectFolders: [] };
  const base = {
    model: "m",
    workingDirectory: "/p",
    onPermissionRequest: () => ({ kind: "approve-once" as const }),
    onUserInputRequest: async () => ({ answer: "", wasFreeform: true }),
    reasoningEffort: "high" as const,
    contextTier: "long_context" as const,
  };
  const config = { ...sdkSessionConfig({ ...base, exact }), ...exactSessionConfig(exact, []) };
  const { enableConfigDiscovery, enableFileHooks, memory, reasoningEffort, contextTier } = config;
  assert.deepEqual(
    { enableConfigDiscovery, enableFileHooks, memory, reasoningEffort, contextTier },
    { enableConfigDiscovery: false, enableFileHooks: false, memory: { enabled: false }, reasoningEffort: "high", contextTier: "long_context" },
  );
});

test("an exact session turns off every server found on the machine and Copilot's own GitHub one, unless the setup declares that name or keeps built-in servers", () => {
  const server = { type: "http" as const, url: "https://example.com", tools: ["*"] };
  assert.deepEqual(serversToDisable(["mine", "local"], { mcpServers: { local: server }, builtInMcpServers: false }), ["mine", "github-mcp-server"]);
  assert.deepEqual(serversToDisable([], { mcpServers: { "github-mcp-server": server }, builtInMcpServers: false }), []);
  assert.deepEqual(serversToDisable(["mine"], { mcpServers: {}, builtInMcpServers: true }), ["mine"]);
});

test("CopilotHarness: with no setup, the runtime and session get what they always have", async (t) => {
  const { put, env, harness, open, runtime, started } = machine(t);
  put("home/.copilot/hooks/a.json", { version: 1, hooks: HOOK });
  await harness.verify();
  await (await open({ setup: undefined })).close();
  assert.equal(started.length, 1);
  assert.equal(started[0], env);
  assert.deepEqual(Object.keys(runtime.session.options).sort(), ["model", "onPermissionRequest", "onUserInputRequest", "workingDirectory"]);
});
