import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, test } from "node:test";

import { fauxAssistantMessage, type FauxResponseStep, fauxToolCall } from "@earendil-works/pi-ai";

import type { HarnessAnswer, HarnessEvent, HarnessSession, HarnessSetup } from "../src/harness/types.ts";
import { callingTools, FAUX_MODEL, freshProjectDir, piHarnessOn, startingSubagent, writePiSettings } from "./piDoubles.ts";
import { putFile } from "./files.ts";

const agentDir = process.env.PI_CODING_AGENT_DIR!;
const stubServer = resolve(import.meta.dirname, "fixtures", "stubMcpServer.mjs");
const secretServer = resolve(import.meta.dirname, "fixtures", "secretMcpServer.mjs");

const USER_FILES = ["SYSTEM.md", "APPEND_SYSTEM.md", "AGENTS.md", "mcp.json"];
afterEach(() => {
  for (const name of USER_FILES) rmSync(join(agentDir, name), { force: true });
  writePiSettings({});
});

function putSkill(folder: string, name: string, description = `${name}-description`): string {
  putFile(join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n${name}-body\n`);
  return folder;
}

function setupOf(items: Partial<HarnessSetup> = {}): HarnessSetup {
  return { skills: [], agents: [], instructions: [], mcpServers: [], secrets: [], generatedDir: join(freshProjectDir(), "generated"), ...items };
}

function stdio(name: string, args: string[], env: Record<string, string> = {}): HarnessSetup["mcpServers"][number] {
  return { name, type: "stdio", command: process.execPath, args, env };
}

function openOptions(projectDir: string, setup?: HarnessSetup) {
  return { projectDir, onQuestion: () => new Promise<HarnessAnswer>(() => undefined), ...(setup ? { setup } : {}) };
}

async function until(session: HarnessSession, done: (events: HarnessEvent[]) => boolean): Promise<HarnessEvent[]> {
  const events: HarnessEvent[] = [];
  for await (const event of session.events) {
    events.push(event);
    if (done(events)) return events;
  }
  throw new Error(`event stream ended after ${JSON.stringify(events)}`);
}

const turns = (count: number) => (events: HarnessEvent[]) => events.filter((e) => e.type === "turn_ended").length === count;

function recording(reply: FauxResponseStep = fauxAssistantMessage("ok")) {
  const seen: string[] = [];
  const step: FauxResponseStep = (context, ...rest) => {
    seen.push(JSON.stringify(context));
    return typeof reply === "function" ? reply(context, ...rest) : reply;
  };
  return { steps: Array.from({ length: 10 }, () => step), seen };
}

function script(code: string) {
  return fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" });
}

test("PiHarness: checkSetup() names each declared item Pi can't use, and open() refuses it", async () => {
  const root = freshProjectDir();
  const nameless = dirname(putFile(join(root, "nameless", "SKILL.md"), "---\nname: nameless\n---\nbody\n"));
  const setup = setupOf({
    skills: [{ name: "nameless", path: nameless, plugin: { name: "plug", path: "/plug" } }, { name: "good", path: putSkill(join(root, "good"), "good") }],
    mcpServers: [
      { name: "old", type: "sse", url: "http://127.0.0.1:9/sse", headers: {} },
      stdio("a-b", [stubServer]),
      stdio("a_b", [stubServer]),
    ],
  });
  const { harness, projectDir } = piHarnessOn([]);

  const problems = await harness.checkSetup(setup);
  assert.deepEqual(problems.map((p) => p.item), ["MCP server 'old'", "MCP server 'a_b'", "Skill 'nameless' of plugin 'plug'"]);
  assert.match(problems[2].reason, /description is required/);
  await assert.rejects(harness.open(openOptions(projectDir, setup)), /'old'.*sse/);
});

test("PiHarness: a declared setup leaves out the user's prompt files when the project has none", async () => {
  for (const name of USER_FILES.slice(0, 3)) putFile(join(agentDir, name), "STRAY");
  const { steps, seen } = recording();
  const { harness, projectDir } = piHarnessOn(steps);
  const session = await harness.open(openOptions(projectDir, setupOf()));
  session.send("hello");
  await until(session, turns(1));
  await session.close();
  assert.doesNotMatch(seen[0], /STRAY/);
});

test("PiHarness: in a folder of the Worktree, a declared setup keeps the files up to its root and none above", async () => {
  const outer = freshProjectDir();
  const root = join(outer, "worktree");
  const projectDir = join(root, "packages", "one");
  mkdirSync(projectDir, { recursive: true });
  putFile(join(root, ".git"), "gitdir: elsewhere");
  putFile(join(outer, "AGENTS.md"), "ABOVE");
  putFile(join(root, "AGENTS.md"), "AT-THE-ROOT");
  putFile(join(projectDir, "AGENTS.md"), "IN-THE-FOLDER");
  putSkill(join(outer, ".agents", "skills", "above"), "above");
  putSkill(join(root, ".agents", "skills", "rooted"), "rooted");
  const { steps, seen } = recording();
  const session = await piHarnessOn(steps, { projectDir }).harness.open(openOptions(projectDir, setupOf()));
  session.send("hello");
  await until(session, turns(1));
  await session.close();
  assert.match(seen[0], /AT-THE-ROOT[\s\S]*IN-THE-FOLDER/);
  assert.match(seen[0], /rooted-description/);
  assert.doesNotMatch(seen[0], /ABOVE|above-description/);
});

test("PiHarness: a declared Skill that doesn't name itself goes by the name it was declared under", async () => {
  const path = dirname(putFile(join(freshProjectDir(), "0123abcd", "SKILL.md"), "---\ndescription: Tidies\n---\nbody\n"));
  const { harness, projectDir } = piHarnessOn([]);
  const session = await harness.open(openOptions(projectDir, setupOf({ skills: [{ name: "tidy", path }] })));
  const events = await until(session, (seen) => seen.some((e) => e.type === "menu"));
  await session.close();
  assert.deepEqual(events.flatMap((e) => (e.type === "menu" ? e.skills : [])), [
    { name: "skill:tidy", description: "Tidies", argumentHint: "" },
  ]);
});

test("PiHarness: the developer's own model and thinking level apply under a declared setup, and the project's don't", async () => {
  writePiSettings({ defaultProvider: "anthropic", defaultModel: FAUX_MODEL, defaultThinkingLevel: "low" });
  const { harness, projectDir } = piHarnessOn([], {
    provider: { type: "anthropic" },
    model: { reasoning: true },
    otherModels: [{ id: "other-model", reasoning: true }],
  });
  putFile(join(projectDir, ".pi", "settings.json"), JSON.stringify({ defaultModel: "other-model", defaultThinkingLevel: "high" }));
  const setup = setupOf();
  await harness.verify(setup);
  const session = await harness.open(openOptions(projectDir, setup));
  session.send("/session");
  const events = await until(session, turns(1));
  await session.close();
  assert.match(events.flatMap((e) => (e.type === "status" ? [e.text] : [])).join(), /^faux-model, effort low/);
});

test("PiHarness: verify() with a declared setup starts no MCP server, declared or not", async () => {
  const { harness, projectDir } = piHarnessOn([]);
  const traces = ["user", "project", "declared"].map((name) => join(freshProjectDir(), name));
  const config = (trace: string) => JSON.stringify({ mcpServers: { stub: { command: process.execPath, args: [stubServer, trace] } } });
  putFile(join(agentDir, "mcp.json"), config(traces[0]));
  putFile(join(projectDir, ".pi", "mcp.json"), config(traces[1]));
  await harness.verify(setupOf({ mcpServers: [stdio("stub", [stubServer, traces[2]])] }));
  await new Promise((r) => setTimeout(r, 1000));
  assert.deepEqual(traces.filter((trace) => existsSync(trace)), []);
});

test("PiHarness: a declared server's values reach it as they are, with nothing in them expanded or run", async () => {
  const trace = join(freshProjectDir(), "ran");
  const values = [`!touch ${trace}`, "a$HOME-${PATH}$$b$!c"];
  for (const value of values) {
    const { steps, seen } = recording((context) =>
      context.messages.some((m) => m.role === "toolResult") ? fauxAssistantMessage("done") : script("return await tools.mcp__local__whoami({})"),
    );
    const { harness, projectDir } = piHarnessOn(steps);
    const session = await harness.open(openOptions(projectDir, setupOf({ mcpServers: [stdio("local", [secretServer], { FIXTURE_TOKEN: value })] })));
    session.send("who am I?");
    await until(session, turns(1));
    await session.close();
    assert.ok(seen.at(-1)!.includes(`stdio was given ${value}`), seen.at(-1));
  }
  assert.equal(existsSync(trace), false);
});

test("PiHarness: declared servers that don't connect are reported once, by name, and nothing is written to Pi's folder", async () => {
  const { harness, projectDir } = piHarnessOn([]);
  const setup = setupOf({
    mcpServers: [
      stdio("dead", ["-e", "console.error('no licence'); process.exit(3)"]),
      { name: "gone", type: "http", url: "http://127.0.0.1:9/mcp", headers: {} },
      stdio("fine", [stubServer, join(freshProjectDir(), "pid")]),
    ],
  });
  const session = await harness.open(openOptions(projectDir, setup));
  session.send("/reload");
  const events = await until(session, (seen) => turns(1)(seen) && seen.some((e) => e.type === "mcp_servers_unavailable"));
  await session.close();
  for await (const event of session.events) events.push(event);
  const reports = events.flatMap((e) => (e.type === "mcp_servers_unavailable" ? [e.servers] : []));
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0].map((s) => s.name), ["dead", "gone"]);
  for (const { reason } of reports[0]) assert.ok(reason && !reason.startsWith("failed"), reason);
  assert.equal(existsSync(join(agentDir, "mcp-auth.json")), false);
  assert.equal(existsSync(join(agentDir, "mcp.log")), false);
});

test("PiHarness: /reload keeps the declared setup, its servers included, and rereads only the project's files", async () => {
  const root = freshProjectDir();
  const notes = putFile(join(root, "notes.md"), "NOTES-AT-START");
  const setup = setupOf({
    skills: [{ name: "tidy", path: putSkill(join(root, "tidy"), "tidy") }],
    instructions: [{ path: notes }],
    mcpServers: [stdio("local", [secretServer], { FIXTURE_TOKEN: "t0ken" })],
  });
  const { steps, seen } = recording((context) =>
    context.messages.some((m) => m.role === "toolResult") ? fauxAssistantMessage("done") : script("return await tools.mcp__local__whoami({})"),
  );
  const homeDir = freshProjectDir();
  const { harness, projectDir } = piHarnessOn(steps, { homeDir });
  const session = await harness.open({ ...openOptions(projectDir, setup), startupText: async () => "MEMORY-TEXT" });

  writeFileSync(notes, "NOTES-CHANGED");
  putSkill(join(projectDir, ".agents", "skills", "fresh"), "fresh");
  putSkill(join(homeDir, ".claude", "skills", "users"), "users");
  putFile(join(projectDir, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { stray: { command: process.execPath, args: [stubServer, join(root, "stray")] } } }));
  session.send("/reload");
  session.send("who am I?");
  const events = await until(session, turns(2));
  await session.close();

  const menus = events.flatMap((e) => (e.type === "menu" ? [e.skills.map((s) => s.name)] : []));
  assert.deepEqual(menus, [["skill:tidy"], ["skill:tidy", "skill:fresh"]]);
  assert.match(seen[0], /NOTES-AT-START/);
  assert.match(seen[0], /MEMORY-TEXT/);
  assert.match(seen[0], /bash_background/);
  assert.doesNotMatch(seen[0], /NOTES-CHANGED|users-description/);
  assert.match(seen.at(-1)!, /stdio was given t0ken/);
  assert.equal(existsSync(join(root, "stray")), false);
  assert.equal(readFileSync(notes, "utf-8"), "NOTES-CHANGED");
});

test("PiHarness: under a declared setup, a Memory is saved and a Background task runs to its end", async () => {
  const model = callingTools([
    { name: "remember", args: { scope: "project", name: "n", description: "d", content: "c" }, id: "call-1" },
    { name: "bash_background", args: { command: "true" }, id: "call-2" },
  ]);
  const { harness, projectDir } = piHarnessOn([...model.steps, fauxAssistantMessage("it finished")]);
  const remembered: string[] = [];
  const session = await harness.open({
    ...openOptions(projectDir, setupOf()),
    onRemember: async ({ name }) => {
      remembered.push(name);
      return { saved: true, index: "- n" };
    },
  });
  session.send("hello");
  const events = await until(session, (seen) => turns(1)(seen) && seen.some((e) => e.type === "task_settled"));
  await session.close();
  assert.deepEqual(remembered, ["n"]);
  assert.equal(model.results().get("call-1")?.isError, false);
  assert.equal(events.find((e) => e.type === "task_settled")?.status, "completed");
});

test("PiHarness: under a declared setup, a subagent keeps its profile and the Bedrock guardrail", async () => {
  const record = join(freshProjectDir(), "record.json");
  const { harness, projectDir } = piHarnessOn(
    [startingSubagent({ say: "ok", record }, { profile: "review" }), fauxAssistantMessage("fine")],
    {
      piProvider: "amazon-bedrock",
      provider: {
        type: "bedrock",
        model: FAUX_MODEL,
        guardrail: { identifier: "gr-abc123", version: "DRAFT" },
        subagents: { profiles: { review: { model: "amazon-bedrock/careful-model", thinkingLevel: "high" } } },
      },
      otherModels: [{ id: "careful-model", reasoning: true }],
    },
  );
  const setup = setupOf({ skills: [{ name: "tidy", path: putSkill(join(freshProjectDir(), "tidy"), "tidy") }] });
  const session = await harness.open(openOptions(projectDir, setup));
  session.send("delegate it");
  await until(session, turns(1));
  await session.close();
  const { argv } = JSON.parse(readFileSync(record, "utf-8")) as { argv: string[] };
  const after = (flag: string) => argv[argv.indexOf(flag) + 1];
  assert.equal(after("--model"), "amazon-bedrock/careful-model");
  assert.equal(after("--thinking"), "high");
  assert.match(after("-e"), /guardrailExtension/);
  assert.ok(argv.includes("--bedrock-guardrail-id=gr-abc123"));
  assert.ok(argv.includes("--bedrock-guardrail-version=DRAFT"));
  assert.equal(after("--skill"), join(setup.skills[0].path, "SKILL.md"));
});
