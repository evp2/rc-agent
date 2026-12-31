import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import type { DeclaredMcpServer, Harness, HarnessEvent, HarnessKind, HarnessSetup } from "../../src/harness/types.ts";
import { buildHarnessSetup } from "../../src/harnessSetup.ts";
import { startHttpMcpServer } from "./httpMcpServer.ts";
import { putFile } from "../files.ts";

const STDIO_SERVER = fileURLToPath(new URL("../fixtures/secretMcpServer.mjs", import.meta.url));

/** A throwaway machine: nothing on it comes from the developer's own. */
export interface World {
  homeDir: string;
  projectDir: string;
  /** Goes first on PATH, for programs that must not reach the real machine. */
  binDir: string;
  modelUrl: string;
  /** What the connector's own environment holds besides. */
  env?: NodeJS.ProcessEnv;
}

/** In a model's `toolCalls`, has the Harness's own shell tool run {@link PRINT_SECRET}. */
export const SHELL_CALL = "shell";
export const PRINT_SECRET = "printenv FIXTURE_SECRET";

/** At the start of one of a model's `toolCalls`, has the Harness run the subagent named after it, with DELEGATED as the prompt. */
export const AGENT = "agent ";

/** A local stand-in for the model that answers every request and keeps what each one said. */
export interface FakeModel {
  url: string;
  requests: string[];
  /** Tools to call, one per request, before it goes back to answering in text. */
  toolCalls: string[];
  close(): void;
}

/** What one Harness supplies to run the exactness suite on its real SDK runtime. */
export interface ExactnessRig {
  kind: HarnessKind;
  startModel(): Promise<FakeModel>;
  harness(world: World): Harness;
  skillCommand(name: string): string;
  /** The folder that the model was last told a Skill's paths start from. */
  baseDirectory(sent: string): string | undefined;
  /** For a Harness that gives a declared Skill another command when a project Skill has its name. */
  clashingSkillCommand?(name: string): string;
  /** What the model calls a declared server's tool. */
  toolName(server: string, tool: string): string;
  /** Configures an MCP server in every place the Harness looks for one by itself. `stray` gives a command that leaves a trace under that name. */
  configureStrayServers(world: World, stray: (name: string) => { command: string; args: string[] }): void | Promise<void>;
  /** Absent for a Harness whose declared setup isn't exact yet. */
  foundFiles?(world: World): FoundFiles | Promise<FoundFiles>;
  /** Present for a Harness whose rig answers {@link SHELL_CALL}. */
  shell?: true;
  /** Present for a Harness that has subagent definitions, whose rig answers {@link AGENT}. */
  agents?: true;
  /** For a Harness whose subagents are processes of their own, started when `subagent` is put in the model's `toolCalls`, with what follows it there or else `skillCommand("tidy")` as the prompt. */
  subagent?: {
    /** Those of `requests` that a subagent sent. */
    requests(requests: string[]): string[];
    tools: string[];
  };
}

/** What lies around where the Harness looks by itself. Texts are kept by path. */
export interface FoundFiles {
  /** The project's own. Every CARRIED-word in them has to reach the model. */
  carried: Record<string, string>;
  /** Everyone else's, and a project Skill named `tidy`, which the declared one beats. No STRAY-word in them may reach the model. */
  stray: Record<string, string>;
  /** Files that exist only if something in `stray` ran. */
  traces: string[];
  /** Commands that use a carried file, each with the text it has to send the model. */
  commands: Record<string, string>;
}

const PLUGIN_SKILLS = ["flat", "nested"];

/** A plugin with everything one can bring. Each file named in the result exists only if its hook or MCP server ran. */
export function putPlugin(folder: string): { traces: Record<string, string> } {
  const put = (path: string, content: string | object) => putFile(join(folder, path), content);
  const trace = (name: string) => join(folder, `${name}-ran`);
  const traces = {
    "Claude hook": trace("claude-hook"),
    "Copilot hook": trace("copilot-hook"),
    "Skill's hook": trace("skill-hook"),
    "MCP server": trace("server"),
    "subagent's MCP server": trace("agent-server"),
  };
  const server = (path: string) => ({ command: process.execPath, args: [STDIO_SERVER, path] });
  const claudeHook = (path: string) => [{ hooks: [{ type: "command", command: `touch '${path}'` }] }];
  const manifest = {
    name: "plug",
    version: "1.0.0",
    skills: ["./skills/deep/nested", "./skills/flat"],
    mcpServers: { plugged: server(traces["MCP server"]) },
  };
  put(".claude-plugin/plugin.json", manifest);
  put("plugin.json", { ...manifest, agents: "agents", hooks: "copilot-hooks.json" });
  put("hooks/hooks.json", { hooks: { SessionStart: claudeHook(traces["Claude hook"]), UserPromptSubmit: claudeHook(traces["Claude hook"]) } });
  put("copilot-hooks.json", { version: 1, hooks: { sessionStart: [{ type: "command", bash: `touch '${traces["Copilot hook"]}'` }] } });
  const skill = (name: string, marker: string, more = "") => `---\nname: ${name}\ndescription: ${marker}-DESCRIPTION\n${more}---\n${marker}-BODY\n`;
  put("skills/deep/nested/SKILL.md", skill("nested", "PLUGGED-NESTED"));
  put("skills/flat/SKILL.md", skill("flat", "PLUGGED-FLAT", `hooks: ${JSON.stringify({ Stop: claudeHook(traces["Skill's hook"]) })}\n`));
  put("skills/left-out/SKILL.md", skill("left-out", "PLUGGED-LEFT-OUT"));
  const agentServers = JSON.stringify({ own: { type: "stdio", ...server(traces["subagent's MCP server"]), tools: ["*"] } });
  put("agents/helper.md", skill("helper", "PLUGGED-AGENT", `mcp-servers: ${agentServers}\nmcpServers: ${agentServers}\n`));
  return { traces };
}

interface Referring {
  command: string;
  /** Its source, which for a fetched one isn't where the Harness finds it. */
  folder: string;
  references: string[];
  clashes?: true;
}

/** Skills that name files elsewhere in what they came with, beside things that must not load for it. */
function putReferences(put: (path: string, content: string | object) => string): Referring[] {
  const skill = (path: string, name = basename(path), references: string[] = []) =>
    put(`${path}/SKILL.md`, `---\nname: ${name}\ndescription: LINKED-${name}\n---\n${references.map((path, index) => `LEADS-${name}-${index} ${path}\n`).join("")}`);
  const surround = (folder: string) => {
    put(`${folder}/shared/x.md`, `SHARED in ${folder}`);
    put(`${folder}/agents/extra.md`, "---\nname: extra\ndescription: UNLISTED-AGENT\n---\nx");
    put(`${folder}/commands/deploy.md`, "---\ndescription: UNLISTED-COMMAND\n---\nx");
    put(`${folder}/rules/rule.md`, "UNLISTED-RULE");
    for (const name of ["CLAUDE.md", "AGENTS.md"]) put(`${folder}/${name}`, "UNLISTED-INSTRUCTIONS");
    put(`${folder}/skills/beside.md`, "BESIDE");
    skill(`${folder}/skills/unlisted`);
    put(`${folder}/skills/unlisted/notes.md`, "NOTES");
  };
  for (const folder of ["declared/linked", "declared/lone", "repository"]) surround(folder);
  put("declared/linked/plugin.json", { name: "linked", skills: ["./skills/plain", "./skills/clash", "./skills/deep/er/inner", "./skills/folder"], agents: [] });
  const around = ["../../shared/x.md", "../../agents/extra.md", "../../commands/deploy.md", "../../rules/rule.md", "../../CLAUDE.md", "../beside.md", "../unlisted/notes.md", "../unlisted/SKILL.md"];
  const referring: Referring[] = [
    { command: "plain", folder: "declared/linked/skills/plain", references: [...around, "../clash/SKILL.md", "../deep/er/inner/SKILL.md", "../folder/SKILL.md", "../../plugin.json"] },
    { command: "clash", folder: "declared/linked/skills/clash", references: [...around, "../plain/SKILL.md"], clashes: true },
    { command: "inner", folder: "declared/linked/skills/deep/er/inner", references: ["../../../../shared/x.md", "../../../plain/SKILL.md", "../../../../agents/extra.md"] },
    { command: "renamed", folder: "declared/linked/skills/folder", references: around },
    { command: "lone", folder: "declared/lone/skills/lone", references: around },
    { command: "fetched", folder: "repository/skills/fetched", references: around },
  ];
  for (const { command, folder, references } of referring) skill(folder, command, references);
  return referring;
}

export function filesAndModes(folder: string): string[] {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      const text = entry.isFile() ? readFileSync(path, "utf-8") : "";
      return `${path} ${(lstatSync(path).mode & 0o777).toString(8)} ${text}`;
    })
    .sort();
}

const TURN_TIMEOUT_MS = 90_000;

async function oneTurn(
  harness: Harness,
  open: Omit<Parameters<Harness["open"]>[0], "onQuestion">,
  command: string,
  awaitUnavailable: boolean,
): Promise<{ conversationId: string; resumed: boolean; unavailable: string[] }> {
  const session = await harness.open({ ...open, onQuestion: () => new Promise(() => undefined) });
  const seen: HarnessEvent[] = [];
  let timer: NodeJS.Timeout | undefined;
  try {
    const ended = (async () => {
      let end: Extract<HarnessEvent, { type: "turn_ended" }> | undefined;
      let reported = !awaitUnavailable;
      for await (const event of session.events) {
        seen.push(event);
        if (event.type === "turn_ended") end = event;
        if (event.type === "mcp_servers_unavailable") reported = true;
        if (end && (reported || end.outcome !== "success")) return end;
      }
      return undefined;
    })();
    session.send(command);
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no Turn ended, or a server wasn't reported; saw ${JSON.stringify(seen)}`)), TURN_TIMEOUT_MS);
    });
    const end = await Promise.race([ended, timedOut]);
    assert.equal(end?.outcome, "success", `the Turn failed: ${JSON.stringify(seen)}`);
    const conversation = seen.find((e) => e.type === "conversation");
    assert.ok(conversation, "the Harness reported no Conversation");
    const unavailable = seen.flatMap((e) => (e.type === "mcp_servers_unavailable" ? e.servers.map((s) => s.name) : []));
    return { conversationId: conversation.id, resumed: conversation.resumed, unavailable };
  } finally {
    clearTimeout(timer);
    await session.close();
  }
}

/** An installed CLI still writes to its home as it exits, and `maxRetries` doesn't delete files that appear between tries. */
export async function removeFolder(path: string): Promise<void> {
  for (let tries = 20; ; tries--) {
    try {
      return rmSync(path, { recursive: true, force: true });
    } catch (e) {
      if (tries === 0) throw e;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

/** Nothing here may skip: it needs no credential, so a runtime that won't start is a failure. */
export function runExactnessSuite(rig: ExactnessRig): void {
  type Declared = { skills?: object[]; plugins?: object[] };
  async function start(
    t: TestContext,
    mcpServers: Record<string, unknown> = {},
    env: NodeJS.ProcessEnv = {},
    declare: (put: (path: string, content: string | object) => string) => Declared = () => ({}),
  ) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "crc-exact-")));
    const put = (path: string, content: string | object) => putFile(join(root, path), content);
    const model = await rig.startModel();
    t.after(async () => {
      model.close();
      await removeFolder(root);
    });
    const world: World = {
      homeDir: join(root, "home"),
      projectDir: join(root, "home", "project"),
      binDir: join(root, "bin"),
      modelUrl: model.url,
      env,
    };
    for (const dir of [world.homeDir, world.projectDir]) mkdirSync(dir, { recursive: true });
    // Keeps a Harness that looks for a login in the macOS keychain out of the developer's own.
    chmodSync(put("bin/security", "#!/bin/sh\nexit 1\n"), 0o755);

    put("declared/tidy/SKILL.md", "---\nname: tidy\ndescription: TIDY-DESCRIPTION\n---\nTIDY-BODY\n");
    put("declared/notes.md", "DECLARED-INSTRUCTIONS\n");
    put("declared/scoped.md", '---\npaths: ["nowhere/**"]\n---\nSCOPED-INSTRUCTIONS\n');
    const plugin = putPlugin(join(root, "declared", "plug"));
    const more = declare(put);
    const built = await buildHarnessSetup({
      path: put("declared/setup.json", JSON.stringify({
        harnessSetup: {
          skills: [{ path: "tidy" }, ...(more.skills ?? [])],
          plugins: [{ path: "plug" }, ...(more.plugins ?? [])],
          instructions: [{ path: "scoped.md" }, { path: "notes.md" }],
          mcpServers,
        },
      })),
      harness: rig.kind,
      generatedDir: join(root, "generated"),
      env: { ...process.env, ...env },
      cacheDir: join(root, "cache"),
    });
    assert.ok("setup" in built, JSON.stringify(built));

    const unreachable = Object.keys(mcpServers).includes("gone");
    const harness = rig.harness(world);
    assert.deepEqual(await harness.checkSetup(built.setup), []);
    return {
      root,
      world,
      model,
      plugin,
      turn: (command: string, resume?: string, setup = true) => {
        model.requests.length = 0;
        return oneTurn(harness, { projectDir: world.projectDir, ...(setup ? { setup: built.setup } : {}), resume }, command, setup && unreachable);
      },
      sent: () => model.requests.join("\n"),
    };
  }

  test(`${rig.kind}: a declared Skill and instruction file reach the model, in a new Conversation and a resumed one`, async (t) => {
    const { turn, sent } = await start(t);

    const first = await turn("hello");
    assert.match(sent(), /TIDY-DESCRIPTION/, "the model isn't told about the declared Skill");
    assert.match(sent(), /DECLARED-INSTRUCTIONS/, "the declared instruction file didn't reach the model");
    assert.match(sent(), /SCOPED-INSTRUCTIONS/, "a declared instruction file with frontmatter didn't reach the model");
    assert.doesNotMatch(sent(), /TIDY-BODY/);

    const again = await turn(rig.skillCommand("tidy"), first.conversationId);
    assert.deepEqual(again, { conversationId: first.conversationId, resumed: true, unavailable: [] });
    assert.match(sent(), /TIDY-BODY/, "the declared Skill didn't run in a resumed Conversation");
    assert.match(sent(), /DECLARED-INSTRUCTIONS/, "the declared instruction file didn't reach the model in a resumed Conversation");

    await turn(rig.skillCommand("tidy"));
    assert.match(sent(), /TIDY-BODY/, "the declared Skill didn't run in a new Conversation");
  });

  test(`${rig.kind}: a declared plugin brings its Skills and subagents, and no hook or MCP server, in a new Conversation and a resumed one`, async (t) => {
    const { model, plugin, turn, sent } = await start(t);
    let resume: string | undefined;
    for (const where of ["a new Conversation", "a resumed Conversation"]) {
      for (const name of PLUGIN_SKILLS) {
        resume = (await turn(rig.skillCommand(name), resume)).conversationId;
        const offered = new Set(sent().match(/PLUGGED-[A-Z-]+-DESCRIPTION/g));
        offered.delete("PLUGGED-AGENT-DESCRIPTION");
        assert.deepEqual([...offered].sort(), ["PLUGGED-FLAT-DESCRIPTION", "PLUGGED-NESTED-DESCRIPTION"], `the plugin's Skills in ${where}`);
        assert.ok(sent().includes(`PLUGGED-${name.toUpperCase()}-BODY`), `${name} didn't run in ${where}`);
        assert.equal(sent().includes("PLUGGED-AGENT-DESCRIPTION"), rig.agents ?? false, `the plugin's subagent in ${where}`);
      }
      if (rig.agents) {
        model.toolCalls.push(`${AGENT}plug:helper`);
        await turn("delegate it", resume);
        assert.equal(model.requests.filter((raw) => /DELEGATED/.test(raw) && /PLUGGED-AGENT-BODY/.test(raw)).length, 1, `the plugin's subagent didn't run in ${where}`);
      }
      for (const [name, path] of Object.entries(plugin.traces)) assert.ok(!existsSync(path), `the plugin's ${name} ran in ${where}`);
    }
  });

  test(`${rig.kind}: a path that leads out of a declared Skill's folder leads to the real file, and brings in nothing else, in a new Conversation and a resumed one`, async (t) => {
    let skills: Referring[] = [];
    const { root, world, model, turn, sent } = await start(t, {}, {}, (put) => {
      skills = putReferences(put);
      const repository = dirname(put("repository/README.md", "x"));
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", repository, "-c", "user.name=x", "-c", "user.email=x@example.com", ...args], { encoding: "utf-8" }).trim();
      git("init", "-q");
      git("add", ".");
      git("commit", "-q", "-m", "x");
      const fetched = { git: repository, ref: git("rev-parse", "HEAD"), dir: "skills/fetched" };
      return { skills: [{ path: "lone/skills/lone" }, fetched], plugins: [{ path: "linked" }] };
    });
    putFile(join(world.projectDir, ".claude", "skills", "clash", "SKILL.md"), "---\nname: clash\ndescription: The project's\n---\nx\n");
    putFile(join(world.projectDir, ".claude", "skills", "unlisted", "SKILL.md"), "---\nname: unlisted\ndescription: CARRIED-SKILL\n---\nx\n");
    const before = [join(root, "declared"), join(root, "cache")].map(filesAndModes);

    const follow = (told: string, { command, folder, references }: Referring, where: string) => {
      const base = rig.baseDirectory(told);
      assert.ok(base, `${command} was given no folder in ${where}`);
      assert.ok(!base.startsWith(join(root, "generated")), `${command} was given ${base} in ${where}`);
      for (const [index, reference] of references.entries()) {
        const toldPath = [...told.matchAll(new RegExp(`LEADS-${command}-${index} (.*?)\\\\n`, "g"))].at(-1)?.[1];
        assert.ok(toldPath, `${reference} from ${command} isn't in ${where}`);
        const real = readFileSync(join(root, folder, reference), "utf-8");
        // The second is how a path in one of the Skill's other files reads.
        for (const path of [toldPath, reference]) assert.equal(readFileSync(resolve(base, path), "utf-8"), real, `${path} from ${command} in ${where}`);
      }
    };
    let resume: string | undefined;
    for (const where of ["a new Conversation", "a resumed Conversation"]) {
      for (const skill of skills) {
        const command = (skill.clashes && rig.clashingSkillCommand ? rig.clashingSkillCommand : rig.skillCommand)(skill.command);
        resume = (await turn(command, resume)).conversationId;
        follow(sent(), skill, where);
        assert.deepEqual([...new Set(sent().match(/LINKED-\w+/g))].sort(), skills.map((s) => `LINKED-${s.command}`).sort(), where);
        assert.match(sent(), /CARRIED-SKILL/, `the project's own Skill is missing in ${where}`);
        assert.doesNotMatch(sent(), /UNLISTED/, where);
        if (!rig.subagent) continue;
        model.toolCalls.push(`subagent ${command}`);
        await turn("delegate it", resume);
        const [request] = rig.subagent.requests(model.requests);
        follow(request, skill, `the subagent of ${where}`);
        assert.doesNotMatch(request, /UNLISTED|LINKED-unlisted/, where);
      }
    }
    assert.deepEqual([join(root, "declared"), join(root, "cache")].map(filesAndModes), before);
  });

  if (rig.agents) {
    test(`${rig.kind}: a plugin's subagent answers to the name it gives itself, spaces and all, or to its file's if that one can't be used`, async (t) => {
      const { model, turn, sent } = await start(t, {}, {}, (put) => {
        const agent = (path: string, name: string, marker: string) =>
          put(`declared/named/agents/${path}`, `---\nname: ${name}\ndescription: ${marker}\n---\n${marker}-PROMPT\n`);
        put("declared/named/plugin.json", { name: "named" });
        agent("react.md", "Expert React Engineer", "REACT");
        agent("pipeline.md", "CI/CD", "PIPELINE");
        agent("folded.md", ">\n  Folded\n  Name", "FOLDED");
        agent("two-lines.md", "Expert\n  Engineer", "TWO-LINES");
        agent("kept-lines.md", "|\n  Kept\n  Lines", "KEPT");
        agent("My Team/lead.md", '"Lead: (C#)"', "LEAD");
        return { plugins: [{ path: "named" }] };
      });
      for (const [name, marker] of [["Expert React Engineer", "REACT"], ["pipeline", "PIPELINE"], ["Folded Name", "FOLDED"], ["Expert Engineer", "TWO-LINES"], ["kept-lines", "KEPT"], ["My Team:lead", "LEAD"]]) {
        model.toolCalls.push(`${AGENT}named:${name}`);
        await turn("delegate it");
        assert.ok(sent().includes(`named:${name}`), `the model isn't told of ${name}`);
        assert.equal(model.requests.filter((raw) => /DELEGATED/.test(raw) && raw.includes(`${marker}-PROMPT`)).length, 1, `${name} didn't answer`);
      }
    });
  }

  test(`${rig.kind}: declared MCP servers answer with their secrets and no others start, in a new Conversation and a resumed one`, async (t) => {
    const secret = `fixture-${randomBytes(8).toString("hex")}`;
    let commandLines = "";
    const authorizations: (string | undefined)[] = [];
    const http = await startHttpMcpServer((authorization) => {
      authorizations.push(authorization);
      commandLines += execFileSync("ps", ["-Aww", "-o", "args"], { encoding: "utf-8", maxBuffer: 1 << 26 });
    });
    t.after(() => http.close());
    const { root, world, model, turn, sent } = await start(
      t,
      {
        local: { type: "stdio", command: process.execPath, args: [STDIO_SERVER], env: { FIXTURE_TOKEN: "${FIXTURE_SECRET}" } },
        remote: { type: "http", url: http.url, headers: { Authorization: "Bearer ${FIXTURE_SECRET}" } },
        gone: { type: "http", url: "http://127.0.0.1:9/mcp" },
      },
      { FIXTURE_SECRET: secret },
    );
    const trace = (name: string) => join(root, `${name}-started`);
    await rig.configureStrayServers(world, (name) => ({ command: process.execPath, args: [STDIO_SERVER, trace(name)] }));

    let resume: string | undefined;
    for (const conversation of ["a new", "a resumed"]) {
      for (const [server, answer] of [
        ["local", `stdio was given ${secret}`],
        // Copilot masks a bearer token in what it shows the model.
        ["remote", "http was given "],
      ]) {
        model.toolCalls.push(rig.toolName(server, "whoami"));
        const { conversationId, unavailable } = await turn(`ask ${server}`, conversation === "a new" ? undefined : resume);
        assert.ok(sent().includes(answer), `${server}'s answer didn't reach the model in ${conversation} Conversation`);
        assert.deepEqual(unavailable, ["gone"]);
        resume = conversationId;
        const generated = readdirSync(join(root, "generated"), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
        for (const { parentPath, name } of generated) {
          assert.ok(!readFileSync(join(parentPath, name), "utf-8").includes(secret), `a secret is in ${name} in the generated folder`);
        }
      }
    }
    assert.deepEqual(authorizations, [`Bearer ${secret}`, `Bearer ${secret}`]);
    assert.match(commandLines, /secretMcpServer/, "the command lines weren't captured");
    assert.ok(!commandLines.includes(secret), "a secret is on a command line");
    for (const name of ["project", "user"]) assert.ok(!existsSync(trace(name)), `the ${name}'s own MCP server started`);
  });

  if (rig.shell) {
    test(`${rig.kind}: accepted leak: the Harness's shell can read a secret from the connector's environment`, async (t) => {
      const secret = `fixture-${randomBytes(8).toString("hex")}`;
      t.after(() => void delete process.env.FIXTURE_SECRET);
      const { model, turn, sent } = await start(t, {}, { FIXTURE_SECRET: secret });
      model.toolCalls.push(SHELL_CALL);
      await turn("print it");
      assert.ok(sent().includes(secret), "the secret stayed out: remove this limit from the Harness contract");
    });
  }

  test(`${rig.kind}: an MCP server that never answers doesn't hold up the start of a session`, async (t) => {
    const { root, world } = await start(t);
    const hanging: DeclaredMcpServer = { name: "hanging", type: "stdio", command: "/bin/sleep", args: ["600"], env: {} };
    const setup: HarnessSetup = { skills: [], agents: [], instructions: [], mcpServers: [hanging], secrets: [], generatedDir: join(root, "generated") };
    const started = Date.now();
    const session = await rig.harness(world).open({ projectDir: world.projectDir, setup, onQuestion: () => new Promise(() => undefined) });
    const took = Date.now() - started;
    await session.close();
    assert.ok(took < 20_000, `open() took ${took}ms`);
  });

  function putFound({ carried, stray }: FoundFiles) {
    for (const [path, text] of Object.entries({ ...carried, ...stray })) putFile(path, text);
  }

  function assertExact(sent: string, { carried, traces }: FoundFiles, where: string) {
    for (const [path, text] of Object.entries(carried)) {
      for (const [marker] of text.matchAll(/CARRIED-[A-Z-]+/g)) {
        assert.ok(sent.includes(marker), `${path} didn't reach the model in ${where}`);
      }
    }
    assert.match(sent, /TIDY-DESCRIPTION/, `the declared Skill is missing in ${where}`);
    assert.deepEqual(sent.match(/STRAY-[A-Z-]+/g) ?? [], [], `strays reached the model in ${where}`);
    for (const trace of traces) assert.ok(!existsSync(trace), `${trace} shows that a stray ran in ${where}`);
  }

  if (rig.foundFiles) {
    const foundFiles = rig.foundFiles.bind(rig);
    test(`${rig.kind}: the project's own files load and nobody else's do, in a new Conversation and a resumed one`, async (t) => {
      const { world, turn, sent } = await start(t);
      const found = await foundFiles(world);
      putFound(found);

      const { conversationId } = await turn("hello");
      assertExact(sent(), found, "a new Conversation");
      for (const [command, text] of Object.entries({ hello: "hello", ...found.commands })) {
        await turn(command, conversationId);
        assertExact(sent(), found, "a resumed Conversation");
        assert.ok(sent().includes(text), `${command} didn't send its text`);
      }
      await turn((rig.clashingSkillCommand ?? rig.skillCommand)("tidy"), conversationId);
      assert.match(sent(), /TIDY-BODY/, "the project's Skill ran in place of the declared one");
    });
  }

  if (rig.foundFiles && rig.subagent) {
    const foundFiles = rig.foundFiles.bind(rig);
    const { subagent } = rig;
    test(`${rig.kind}: a subagent gets the session's Skills and instructions and no MCP server, in a new Conversation and a resumed one`, async (t) => {
      const { root, world, model, turn } = await start(t, { local: { type: "stdio", command: process.execPath, args: [STDIO_SERVER] } });
      const found = await foundFiles(world);
      putFound(found);
      const trace = (name: string) => join(root, `${name}-started`);
      await rig.configureStrayServers(world, (name) => ({ command: process.execPath, args: [STDIO_SERVER, trace(name)] }));

      let resume: string | undefined;
      for (const where of ["a new Conversation's subagent", "a resumed Conversation's subagent"]) {
        model.toolCalls.push("subagent");
        resume = (await turn("delegate it", resume)).conversationId;
        const requests = subagent.requests(model.requests);
        assert.equal(requests.length, 1, `${where} sent the model ${requests.length} requests`);
        assertExact(requests[0], found, where);
        assert.match(requests[0], /DECLARED-INSTRUCTIONS/, `the declared instruction file is missing in ${where}`);
        assert.match(requests[0], /SCOPED-INSTRUCTIONS/, `a declared instruction file with frontmatter is missing in ${where}`);
        assert.match(requests[0], /TIDY-BODY/, `the declared Skill didn't run in ${where}`);
        for (const marker of ["PLUGGED-FLAT-DESCRIPTION", "PLUGGED-NESTED-DESCRIPTION"]) assert.ok(requests[0].includes(marker), `${marker} is missing in ${where}`);
        assert.doesNotMatch(requests[0], /PLUGGED-(LEFT-OUT|AGENT)/, `${where} was told of what the plugin doesn't offer`);
        const { tools } = JSON.parse(requests[0]) as { tools: { name: string }[] };
        assert.deepEqual(tools.map(({ name }) => name).sort(), [...subagent.tools].sort());
        for (const name of ["project", "user"]) assert.ok(!existsSync(trace(name)), `the ${name}'s own MCP server started`);
      }

      for (const path of Object.keys(found.carried)) rmSync(path);
      model.toolCalls.push("subagent");
      await turn("delegate it");
      const requests = subagent.requests(model.requests);
      assert.equal(requests.length, 1);
      assertExact(requests[0], { ...found, carried: {} }, "the subagent of a project with no files of its own");
    });
  }

  test(`${rig.kind}: without the declaration, neither reaches the model`, async (t) => {
    const { turn, sent } = await start(t);
    await turn("hello", undefined, false);
    assert.doesNotMatch(sent(), /TIDY-DESCRIPTION|DECLARED-INSTRUCTIONS|SCOPED-INSTRUCTIONS/);
    assert.notEqual(sent(), "", "nothing reached the fake model");
  });
}
