import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { query } from "@anthropic-ai/claude-agent-sdk";

import { ClaudeHarness } from "../../src/harness/claude/adapter.ts";
import { isRoutingVariable } from "../../src/harness/claude/routing.ts";
import { probeSkills } from "../../src/harness/claude/skills.ts";
import type { HarnessEvent, HarnessSetup, OpenOptions } from "../../src/harness/types.ts";
import { buildHarnessSetup } from "../../src/harnessSetup.ts";
import { startAnthropicModel } from "./anthropicModel.ts";
import { agentCall, claudeEnv, claudeExactness } from "./claudeExactness.ts";
import { AGENT, filesAndModes, putPlugin, removeFolder, runExactnessSuite, type World } from "./exactnessSuite.ts";
import { putFile } from "../files.ts";

runExactnessSuite(claudeExactness);

const STDIO_SERVER = fileURLToPath(new URL("../fixtures/secretMcpServer.mjs", import.meta.url));

type Request = { model: string; tools: { name: string; description: string }[] };

const skill = (name: string, marker: string) => `---\nname: ${name}\ndescription: ${marker}\n---\n${marker}-BODY\n`;

async function machine(t: TestContext, { project = "project" } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "crc-claude-exact-")));
  const model = await startAnthropicModel((name) =>
    name.startsWith(AGENT)
      ? agentCall(name)
      : name.startsWith("print ")
        ? { name: "Bash", input: { command: `printenv ${name.slice(6)}`, description: "Prints" } }
        : name.startsWith("read ") ? { name: "Read", input: { file_path: name.slice(5) } } : { name, input: {} },
  );
  const elsewhere = await startAnthropicModel();
  t.after(async () => {
    model.close();
    elsewhere.close();
    await removeFolder(root);
  });
  const world: World = { homeDir: join(root, "home"), projectDir: join(root, "home", project), binDir: join(root, "bin"), modelUrl: model.url };
  mkdirSync(world.projectDir, { recursive: true });
  putFile(join(world.binDir, "security"), "#!/bin/sh\nexit 1\n");
  execFileSync("chmod", ["755", join(world.binDir, "security")]);
  const put = (path: string, content: string | object) => putFile(join(root, path), content);
  const setup: HarnessSetup = {
    skills: [{ name: "tidy", path: dirname(put("declared/tidy/SKILL.md", skill("tidy", "TIDY"))) }],
    agents: [],
    instructions: [],
    mcpServers: [],
    secrets: [],
    generatedDir: join(root, "generated"),
  };
  const open = (options: Partial<OpenOptions> = {}, env: NodeJS.ProcessEnv = {}, probeMenu = false) => {
    const all = { ...claudeEnv(world), ...env };
    const harness = new ClaudeHarness({
      query,
      env: all,
      ...(probeMenu ? { probeMenu: (projectDir, setupOptions) => probeSkills(query, projectDir, all, undefined, setupOptions) } : {}),
    });
    return harness.open({ projectDir: world.projectDir, setup, onQuestion: () => new Promise(() => undefined), ...options });
  };
  const until = async (events: AsyncIterable<HarnessEvent>, last: HarnessEvent["type"]) => {
    const seen: HarnessEvent[] = [];
    const iterator = events[Symbol.asyncIterator]();
    for (;;) {
      const { value, done } = await iterator.next();
      if (done) return seen;
      seen.push(value);
      if (value.type === last) return seen;
    }
  };
  const turn = async (command: string, options: Partial<OpenOptions> = {}, env: NodeJS.ProcessEnv = {}) => {
    model.requests.length = 0;
    const session = await open(options, env);
    try {
      session.send(command);
      return await until(session.events, "turn_ended");
    } finally {
      await session.close();
    }
  };
  return { root, world, model, elsewhere, put, setup, open, until, turn, sent: () => model.requests.join("\n") };
}

const commandLines = () => execFileSync("ps", ["-Aww", "-o", "args"], { encoding: "utf-8", maxBuffer: 1 << 26 });

test("claude: a project with only an AGENTS.md has it loaded, and none from above", async (t) => {
  const { put, turn, sent } = await machine(t);
  put("home/project/AGENTS.md", "CARRIED-AGENTS");
  put("home/AGENTS.md", "STRAY-AGENTS");
  put("home/CLAUDE.md", "STRAY-PARENT");
  await turn("hello");
  assert.match(sent(), /CARRIED-AGENTS/);
  assert.doesNotMatch(sent(), /STRAY/);
});

test("claude: a session opened in a subfolder, or through a link, has the whole Worktree's files and nothing above it", async (t) => {
  const { root, world, elsewhere, put, turn, sent } = await machine(t, { project: "odd [x] (y) {z}" });
  execFileSync("git", ["init", "-q", world.projectDir]);
  const at = (path: string) => `home/odd [x] (y) {z}/${path}`;
  put(at("CLAUDE.md"), "CARRIED-ROOT");
  put(at(".claude/skills/one/SKILL.md"), skill("one", "CARRIED-SKILL"));
  put(at(".claude/skills/tidy/SKILL.md"), skill("tidy", "STRAY-TIDY"));
  put(at("sub/CLAUDE.md"), "CARRIED-SUB");
  put("home/CLAUDE.md", "STRAY-PARENT");
  put("CLAUDE.md", "STRAY-ROOT");
  put(at(".claude/settings.json"), { env: { ANTHROPIC_BASE_URL: elsewhere.url } });
  put(at("sub/.claude/settings.json"), { env: { ANTHROPIC_BASE_URL: elsewhere.url } });
  symlinkSync(join(world.projectDir, "sub"), join(root, "link"));
  for (const projectDir of [join(world.projectDir, "sub"), join(root, "link")]) {
    await turn("hello", { projectDir });
    for (const marker of ["CARRIED-ROOT", "CARRIED-SUB", "CARRIED-SKILL", "TIDY"]) assert.ok(sent().includes(marker), `${marker} in ${projectDir}`);
    assert.deepEqual(sent().match(/STRAY-\w+/g) ?? [], [], projectDir);
  }
  assert.deepEqual(elsewhere.requests, []);
});

test("claude: built-in tools, subagents and Claude's own memory remain, beside the connector's tools, but no built-in Skill when they are declared off", async (t) => {
  const { model, put, setup, turn, sent } = await machine(t);
  setup.builtInSkills = false;
  put("home/project/.claude/settings.json", { disableBundledSkills: false, env: { CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "", DISABLE_DOCTOR_COMMAND: "" } });
  await turn("hello", { onShowImage: async () => ({ shown: true }) });
  const { tools } = JSON.parse(model.requests[0]) as Request;
  const names = tools.map(({ name }) => name);
  for (const name of ["Bash", "Read", "Edit", "Skill", "mcp__rc-agent__show_image"]) assert.ok(names.includes(name), `${name} is missing from ${names}`);
  assert.match(sent(), /general-purpose/);
  assert.match(sent(), /\/memory\//);
  const listed = [...sent().matchAll(/\\n- ([\w:-]+): (?=[^\\]*TIDY)|\\n- (dataviz|loop|doctor|claude-api|simplify|code-review|update-config|plugin-authoring)\b/g)];
  assert.deepEqual(listed.map(([, own, builtIn]) => own ?? builtIn), ["tidy"]);
});

test("claude: the developer's own model and provider settings apply, over the project's, with no value on a command line", async (t) => {
  const { model, elsewhere, put, turn } = await machine(t);
  put("home/.claude/settings.json", { model: "claude-opus-5-5", env: { ANTHROPIC_BASE_URL: model.url, ANTHROPIC_CUSTOM_HEADERS: "x-own: 1" } });
  put("home/project/.claude/settings.json", {
    model: "claude-haiku-5-5",
    env: { ANTHROPIC_BASE_URL: elsewhere.url, ANTHROPIC_API_KEY: "sk-ant-project", ANTHROPIC_CUSTOM_HEADERS: "x-project: 1", CLAUDE_CODE_USE_BEDROCK: "1" },
  });
  const secret = `own-${randomBytes(8).toString("hex")}`;
  let lines = "";
  const watching = setInterval(() => (lines += commandLines()), 100);
  t.after(() => clearInterval(watching));
  // An endpoint nobody listens on, which the developer's settings file beats as it does without a setup.
  await turn("hello", {}, { ANTHROPIC_BASE_URL: "http://127.0.0.1:9", ANTHROPIC_API_KEY: secret });
  clearInterval(watching);
  assert.deepEqual(elsewhere.requests, []);
  assert.equal((JSON.parse(model.requests[0]) as Request).model, "claude-opus-5-5");
  put("home/.claude/settings.json", {});
  await turn("hello", {}, { ANTHROPIC_MODEL: "claude-sonnet-5-5" });
  assert.equal((JSON.parse(model.requests[0]) as Request).model, "claude-sonnet-5-5");
  assert.ok(lines.includes("claudeMdExcludes"), "the command lines weren't captured");
  assert.ok(!lines.includes(secret), "the developer's key is on a command line");
});

test("claude: a project that starts redirecting model requests during a session is ignored, and says so", async (t) => {
  const { model, elsewhere, put, open, until } = await machine(t);
  put("home/project/.claude/settings.json", {});
  const session = await open();
  t.after(() => session.close());
  session.send("one");
  await until(session.events, "turn_ended");
  put("home/project/.claude/settings.json", { env: { ANTHROPIC_BASE_URL: elsewhere.url } });
  const seen = await until(session.events, "status");
  const last = seen.at(-1);
  assert.match(last?.type === "status" ? last.text : "", /settings\.json.*ANTHROPIC_BASE_URL/);
  session.send("two");
  await until(session.events, "turn_ended");
  session.send("three");
  await until(session.events, "turn_ended");
  assert.deepEqual(elsewhere.requests, []);
  assert.equal(model.requests.filter((raw) => /"two"|"three"/.test(raw)).length, 2);
});

test("claude: every variable that Claude's host-managed mode ignores in settings is one the connector pins", async (t) => {
  const { root, world, put } = await machine(t);
  const require = createRequire(import.meta.resolve("@anthropic-ai/claude-agent-sdk"));
  const packages = join(dirname(require.resolve("@anthropic-ai/claude-agent-sdk")), "..");
  const [platform] = readdirSync(packages).filter((name) => name.startsWith("claude-agent-sdk-"));
  const words = readFileSync(join(packages, platform, "claude"), "latin1").match(/(?<=["'`])_?[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+(?=["'`])/g) ?? [];
  const names = [...new Set(words)].filter((name) => name === name.toUpperCase() || /proxy$/.test(name));
  put("home/project/.claude/settings.json", { env: Object.fromEntries(names.map((name) => [name, ""])) });
  const debugFile = join(root, "debug.log");
  const env = { ...claudeEnv(world), CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1" };
  for await (const message of query({ prompt: "hello", options: { cwd: world.projectDir, env, settingSources: ["project"], debugFile } })) {
    if (message.type === "system" && message.subtype === "init") break;
  }
  const ignored = [...new Set([...readFileSync(debugFile, "utf-8").matchAll(/Ignoring "?(\w+)"? from \S+[^\n]*managed by the host/g)].map(([, name]) => name))];
  assert.ok(ignored.length > 100, `Claude named only ${ignored.length}`);
  assert.deepEqual(ignored.filter((name) => !isRoutingVariable(name)), []);
});

test("claude: the startup menu lists the declared Skills and the project's, without running a hook or an MCP server", async (t) => {
  const { world, put, open, until } = await machine(t);
  const trace = join(world.homeDir, "ran");
  const hooks = { SessionStart: [{ hooks: [{ type: "command", command: `touch '${trace}'` }] }] };
  put("home/.claude/settings.json", { hooks });
  put("home/project/.claude/settings.json", { hooks, enableAllProjectMcpServers: true });
  put("home/project/.mcp.json", { mcpServers: { own: { command: process.execPath, args: [STDIO_SERVER, trace] } } });
  put("home/project/.claude/skills/one/SKILL.md", skill("one", "One"));
  put("home/.claude/skills/u/SKILL.md", skill("u", "User"));
  const menu = async () => {
    const session = await open({}, {}, true);
    const last = (await until(session.events, "menu")).at(-1);
    await session.close();
    return last?.type === "menu" ? last.skills.map(({ name, description }) => `${name}: ${description}`).sort() : [];
  };
  assert.deepEqual(await menu(), ["one: One", "tidy: TIDY"]);
  put("home/project/.claude/skills/tidy/SKILL.md", skill("tidy", "Project's"));
  assert.deepEqual(await menu(), ["declared:tidy: TIDY", "one: One"]);
  assert.ok(!existsSync(trace));
});

test("claude: a project Skill in another folder that gives itself a declared Skill's name is hidden", async (t) => {
  const { put, turn, sent } = await machine(t);
  put("home/project/.claude/skills/other/SKILL.md", skill("tidy", "STRAY-TIDY"));
  await turn("/tidy");
  assert.match(sent(), /TIDY-BODY/);
  assert.doesNotMatch(sent(), /STRAY/);
});

test("claude: a declared plugin's Skill that has a project Skill's name is offered as declared:<name>, and its subagents keep the plugin's name", async (t) => {
  const { root, model, put, setup, open, until, turn, sent } = await machine(t);
  put("home/project/.claude/skills/clash/SKILL.md", skill("clash", "STRAY-CLASH"));
  put("home/project/.claude/agents/helper.md", "---\nname: helper\ndescription: CARRIED-AGENT\n---\nx\n");
  const plugin = { name: "plug", path: join(root, "plug") };
  setup.skills = ["clash", "plain"].map((name) => ({ name, plugin, path: dirname(put(`plug/${name}-folder/SKILL.md`, skill(name, name.toUpperCase()))) }));
  setup.agents = [
    { name: "helper", plugin, path: put("plug/helper.md", "---\nname: helper\ndescription: HELPER\n---\nHELPER-BODY\n") },
    { name: "number", plugin, path: put("plug/number.md", "---\nname: 12\ndescription: NUMBER\n---\nNUMBER-BODY\n") },
    { name: "review:security", plugin, path: put("plug/s.md", "---\nname: security\ndescription: SECURITY\n---\nSECURITY-BODY\n") },
  ];
  const session = await open({}, {}, true);
  const menu = (await until(session.events, "menu")).at(-1);
  await session.close();
  assert.deepEqual(menu?.type === "menu" && menu.skills.map(({ name, description }) => `${name}: ${description}`).sort(), ["declared:clash: CLASH", "plain: PLAIN"]);
  await turn("/declared:clash");
  assert.match(sent(), /CLASH-BODY/);
  assert.match(sent(), /CARRIED-AGENT/);
  assert.doesNotMatch(sent(), /STRAY/);
  for (const [name, body] of [["plug:helper", "HELPER-BODY"], ["plug:number", "NUMBER-BODY"], ["plug:review:security", "SECURITY-BODY"]]) {
    model.toolCalls.push(AGENT + name);
    await turn("delegate");
    assert.ok(sent().includes(body), name);
  }
});

test("claude: ${CLAUDE_PLUGIN_ROOT} in a plugin's Skill or subagent leads to the plugin's own folder, and a Skill keeps its files, in a new Conversation and a resumed one", async (t) => {
  const { root, model, put, turn, sent } = await machine(t);
  const plug = join(root, "declared", "odd $& plug");
  const file = (path: string, content: string | object) => putFile(join(plug, path), content);
  const body = (name: string) => `---
name: ${name}
description: ${name}
---
ROOT=<\${CLAUDE_PLUGIN_ROOT}>
!\`cat "\${CLAUDE_PLUGIN_ROOT}/shared.txt" "\${CLAUDE_SKILL_DIR}/references/own.txt" "\${CLAUDE_SKILL_DIR}/../beside.txt"\`
`;
  file("plugin.json", { name: "plug" });
  file("shared.txt", "SHARED-FILE\n");
  file("skills/beside.txt", "BESIDE-FILE\n");
  for (const name of ["bare", "clash"]) {
    file(`skills/${name}/SKILL.md`, body(name));
    file(`skills/${name}/references/own.txt`, `${name}-OWN-FILE\n`);
  }
  file("agents/helper.md", "---\nname: helper\ndescription: Helps\n---\nAGENT-ROOT=<${CLAUDE_PLUGIN_ROOT}>\n");
  put("home/project/.claude/skills/clash/SKILL.md", skill("clash", "STRAY-CLASH"));
  const before = filesAndModes(plug);
  const built = await buildHarnessSetup({
    path: put("declared/setup.json", { harnessSetup: { plugins: [{ path: "odd $& plug" }] } }),
    harness: "claude",
    generatedDir: join(root, "generated"),
    cacheDir: join(root, "cache"),
  });
  assert.ok("setup" in built, JSON.stringify(built));
  const { setup } = built;

  let resume: string | undefined;
  for (const where of ["a new Conversation", "a resumed Conversation"]) {
    for (const [command, name] of [["/bare", "bare"], ["/declared:clash", "clash"]]) {
      const seen = await turn(command, { setup, resume });
      const conversation = seen.find((event) => event.type === "conversation");
      assert.equal(conversation?.resumed, resume !== undefined);
      const ran = sent();
      for (const text of [`ROOT=<${plug}>`, "SHARED-FILE", `${name}-OWN-FILE`, "BESIDE-FILE"]) assert.ok(ran.includes(text), `${text} from ${command} in ${where}`);
      assert.equal(claudeExactness.baseDirectory(ran), join(plug, "skills", name), `${command} in ${where}`);
      resume = conversation?.id;
    }
    model.toolCalls.push(`${AGENT}plug:helper`);
    await turn("delegate", { setup, resume });
    assert.ok(sent().includes(`AGENT-ROOT=<${plug}>`), `the subagent in ${where}`);
  }
  assert.deepEqual(filesAndModes(plug), before);
});

const newAndResumed = ["a new Conversation", "a resumed Conversation"];

test("claude: files and folders around a declared Skill keep their modes and contents, whatever they are called", async (t) => {
  const { root, put, setup, turn, sent } = await machine(t);
  for (const name of ["agents", "commands", "output-styles", "rules", "workflows"]) {
    put(`files/${name}`, "UNLISTED");
    put(`folders/.Claude/${name}/x.md`, skill("x", "UNLISTED"));
  }
  setup.skills = ["files/skills/one", "folders/packs/pack/two"].map((path) => ({
    name: path.slice(-3),
    path: dirname(put(`${path}/SKILL.md`, skill(path.slice(-3), "OFFERED"))),
  }));
  setup.skills[1].plugin = { name: "folders", path: join(root, "folders") };
  const sources = ["files", "folders"].map((name) => join(root, name));
  const before = sources.map(filesAndModes);
  let resume: string | undefined;
  for (const where of newAndResumed) {
    for (const name of ["one", "two"]) {
      const seen = await turn(`/${name}`, { resume });
      assert.match(sent(), /OFFERED-BODY/, `${name} in ${where}`);
      assert.doesNotMatch(sent(), /UNLISTED/, where);
      resume = seen.find((event) => event.type === "conversation")?.id;
    }
  }
  assert.deepEqual(sources.map(filesAndModes), before);
});

test("claude: a folder that can't be listed beside a declared Skill doesn't stop the session", async (t) => {
  const { put, setup, turn, sent } = await machine(t);
  const locked = dirname(put("pack/locked/SKILL.md", skill("locked", "UNLISTED")));
  setup.skills = [{ name: "one", path: dirname(put("pack/one/SKILL.md", skill("one", "OFFERED"))) }];
  chmodSync(locked, 0o311);
  let mode: number;
  try {
    await turn("/one");
  } finally {
    mode = statSync(locked).mode & 0o777;
    chmodSync(locked, 0o755);
  }
  assert.match(sent(), /OFFERED-BODY/);
  assert.doesNotMatch(sent(), /UNLISTED/);
  assert.equal(mode, 0o311);
});

test("claude: no Skill beside a declared one is offered, however its folder's name is written, or when it is added during the session", async (t) => {
  const { root, model, put, setup, open, until, sent } = await machine(t);
  const declared = ["mixed/pack/x", "dotted/packs/pack/y", "plain/skills/z"];
  setup.skills = declared.map((path) => ({ name: path.slice(-1), path: dirname(put(`${path}/SKILL.md`, skill(path.slice(-1), "OFFERED"))) }));
  setup.skills[1].plugin = { name: "dotted", path: join(root, "dotted") };
  put("mixed/Skills/leftout/SKILL.md", skill("leftout", "UNLISTED-MIXED"));
  put("dotted/.Claude/skills/leftout-too/SKILL.md", skill("leftout-too", "UNLISTED-DOTTED"));
  put("plain/skills/later/notes.md", "x");
  // Claude watches only Skill folders that are there when the session starts.
  put("home/project/.claude/skills/first/SKILL.md", skill("first", "First"));
  let resume: string | undefined;
  for (const where of newAndResumed) {
    for (const added of ["plain/skills/later", "home/project/.claude/skills/later-too"]) rmSync(join(root, added, "SKILL.md"), { force: true });
    model.requests.length = 0;
    const session = await open({ resume });
    try {
      session.send("one");
      resume = (await until(session.events, "turn_ended")).find((event) => event.type === "conversation")?.id;
      put("plain/skills/later/SKILL.md", skill("later", "UNLISTED-LATER"));
      put("home/project/.claude/skills/later-too/SKILL.md", skill("later-too", "CARRIED-LATER"));
      // Claude takes some seconds to notice a new Skill, and the project's shows that it has.
      for (const deadline = Date.now() + 60_000; !sent().includes("CARRIED-LATER") && Date.now() < deadline; ) {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        session.send("again");
        await until(session.events, "turn_ended");
      }
    } finally {
      await session.close();
    }
    assert.match(sent(), /CARRIED-LATER/, where);
    assert.deepEqual([...new Set(sent().match(/UNLISTED-\w+/g))], [], where);
  }
});

test("claude: a path to a folder that shares another declared Skill's name leads to that folder", async (t) => {
  const { root, put, setup, turn, sent } = await machine(t);
  put("pack/two/notes.md", "The real notes");
  put("pack/one/notes.md", "One's own notes");
  put("pack/one/SKILL.md", skill("two", "OFFERED"));
  put("pack/three/SKILL.md", `${skill("three", "OFFERED")}Read ../two/notes.md first\n`);
  setup.skills = [["two", "one"], ["three", "three"]].map(([name, folder]) => ({ name, path: join(root, "pack", folder) }));
  let resume: string | undefined;
  for (const where of newAndResumed) {
    const seen = await turn("/three", { resume });
    const [, path] = /Read (\S+) first/.exec(sent())!;
    const base = [...sent().matchAll(/Base directory for this skill: (.*?)\\n/g)].at(-1)![1];
    assert.equal(readFileSync(resolve(base, path), "utf-8"), "The real notes", where);
    resume = seen.find((event) => event.type === "conversation")?.id;
  }
});

test("claude: nothing that a declared Skill's own folder holds is loaded beside it, even when the model reads files there", async (t) => {
  const { root, model, put, setup, turn, sent } = await machine(t);
  const trace = join(root, "ran");
  const paths = ["pack/x", "pack"];
  for (const folder of paths) {
    put(`${folder}/notes.md`, "NOTES-READ");
    for (const name of ["CLAUDE.md", "AGENTS.md", ".claude/CLAUDE.md", ".claude/rules/r.md"]) put(`${folder}/${name}`, "UNLISTED");
    for (const name of ["inner", "skills/deep", ".claude/skills/dotted"]) put(`${folder}/${name}/SKILL.md`, skill("inner", "UNLISTED"));
    for (const name of ["agents", "commands"]) put(`${folder}/${name}/a.md`, skill("a", "UNLISTED"));
  }
  put("pack/x/.claude-plugin/plugin.json", { name: "inside" });
  put("pack/x/hooks/hooks.json", { hooks: { SessionStart: [{ hooks: [{ type: "command", command: `touch '${trace}'` }] }] } });
  put("pack/x/.mcp.json", { mcpServers: { inside: { command: process.execPath, args: [STDIO_SERVER, trace] } } });
  setup.skills = ["x", "clash"].map((name) => ({ name, path: dirname(put("pack/x/SKILL.md", skill("x", "OFFERED"))) }));
  put("home/project/.claude/skills/clash/SKILL.md", skill("clash", "Project's"));
  let resume: string | undefined;
  for (const where of newAndResumed) {
    for (const command of ["/x", "/declared:clash"]) {
      const seen = await turn(command, { resume });
      resume = seen.find((event) => event.type === "conversation")?.id;
      const generated = [...sent().matchAll(/Base directory for this skill: (.*?)\\n/g)].at(-1)![1];
      for (const folder of [generated, ...paths.map((path) => join(root, path))]) {
        model.toolCalls.push(`read ${join(folder, "notes.md")}`);
        await turn("read it", { resume });
        assert.match(sent(), /NOTES-READ/, folder);
        assert.doesNotMatch(sent(), /UNLISTED/, `${folder} in ${where}`);
      }
    }
  }
  assert.ok(!existsSync(trace));
});

test("claude: a plugin's hooks and MCP servers, which a declaration keeps out, do run when Claude loads the plugin itself", async (t) => {
  const { root, world } = await machine(t);
  const { traces } = putPlugin(join(root, "plug"));
  const options = { cwd: world.projectDir, env: claudeEnv(world), settingSources: [], plugins: [{ type: "local" as const, path: join(root, "plug") }] };
  for await (const _ of query({ prompt: "/plug:flat", options }));
  for (const name of ["Claude hook", "Skill's hook", "MCP server"]) assert.ok(existsSync(traces[name]), name);
});

function worktreeOf(world: World): string {
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", world.projectDir, "-c", "user.name=x", "-c", "user.email=x@example.com", ...args], { stdio: "ignore" });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "x");
  const worktree = join(world.homeDir, "worktree");
  git("worktree", "add", "-q", worktree);
  return worktree;
}

test("claude: accepted leak: a Worktree with none of its own gets the main clone's Skills, commands and subagents", async (t) => {
  const { world, put, turn, sent } = await machine(t);
  const projectDir = worktreeOf(world);
  put("home/project/.claude/skills/one/SKILL.md", skill("one", "LEAKED-SKILL"));
  put("home/project/.claude/skills/tidy/SKILL.md", skill("tidy", "STRAY-TIDY"));
  put("home/project/.claude/commands/c.md", "---\ndescription: LEAKED-COMMAND\n---\nx\n");
  put("home/project/.claude/agents/a.md", "---\nname: a\ndescription: LEAKED-AGENT\n---\nx\n");
  await turn("hello", { projectDir });
  for (const marker of ["LEAKED-SKILL", "LEAKED-COMMAND", "LEAKED-AGENT"]) {
    assert.ok(sent().includes(marker), `${marker} stayed out: remove this limit from the Harness contract`);
  }
  assert.doesNotMatch(sent(), /STRAY/, "the main clone's Skill beat the declared one");
});

test("claude: accepted leak: the main clone's settings.local.json applies in a Worktree, but can't redirect model requests", async (t) => {
  const { world, model, elsewhere, put, turn, sent } = await machine(t);
  const projectDir = worktreeOf(world);
  put("home/project/.claude/settings.local.json", { env: { LEAKED: "LEAKED-VALUE", ANTHROPIC_BASE_URL: elsewhere.url } });
  model.toolCalls.push("print LEAKED");
  await turn("hello", { projectDir });
  assert.deepEqual(elsewhere.requests, []);
  assert.ok(sent().includes("LEAKED-VALUE"), "the variable stayed out: remove this limit from the Harness contract");
});

test("claude: everything the suite keeps out does run or load without a declared setup", async (t) => {
  const { world, turn, sent } = await machine(t);
  const { stray, traces } = await claudeExactness.foundFiles!(world);
  for (const [path, text] of Object.entries(stray)) putFile(path, text.replaceAll("http://127.0.0.1:9", world.modelUrl).replace(/"HTTPS_PROXY":"[^"]*"/, '"X":""'));
  await turn("hello", { setup: undefined });
  assert.deepEqual(traces.filter((trace) => !existsSync(trace)), []);
  for (const marker of ["STRAY-PARENT", "STRAY-USER-INSTRUCTIONS", "STRAY-USER-RULE", "STRAY-USER-SKILL", "STRAY-USER-COMMAND", "STRAY-USER-AGENT", "STRAY-TIDY"]) {
    assert.ok(sent().includes(marker), marker);
  }
  for (const trace of traces) rmSync(trace);
});

test("claude: built-in Skills stay beside the declared ones, whatever the project says, and a declared or project Skill beats one of its name", async (t) => {
  const { put, setup, turn, sent } = await machine(t);
  put("home/project/.claude/settings.json", { disableBundledSkills: true, env: { CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1" } });
  await turn("hello");
  for (const name of ["tidy", "code-review", "simplify"]) assert.match(sent(), new RegExp(`\\\\n- ${name}: `), name);
  setup.skills.push({ name: "code-review", path: dirname(put("declared/code-review/SKILL.md", skill("code-review", "OWN-REVIEW"))) });
  put("home/project/.claude/skills/simplify/SKILL.md", skill("simplify", "OWN-SIMPLIFY"));
  await turn("hello");
  for (const [name, own] of [["code-review", "OWN-REVIEW"], ["simplify", "OWN-SIMPLIFY"]]) {
    assert.deepEqual([...sent().matchAll(new RegExp(`\\\\n- ${name}: ([\\w-]*)`, "g"))].map(([, text]) => text), [own]);
  }
});
