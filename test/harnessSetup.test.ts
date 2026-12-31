import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { buildHarnessSetup, maskSecrets } from "../src/harnessSetup.ts";
import type { HarnessKind } from "../src/harness/types.ts";
import { putFile } from "./files.ts";

const GENERATED = "/generated";

function world() {
  const root = mkdtempSync(join(tmpdir(), "crc-setup-"));
  const homeDir = join(root, "home");
  const put = (path: string, content: string | object) => putFile(join(root, path), content);
  const skill = (folder: string, name = folder.split("/").at(-1)!) =>
    dirname(put(`${folder}/SKILL.md`, `---\nname: ${name}\ndescription: about ${name}\n---\nDo it.\n`));
  const program = (path: string) => {
    const full = put(path, "#!/bin/sh\n");
    chmodSync(full, 0o755);
    return full;
  };
  const env = { PATH: join(root, "bin"), TOKEN: "s3cret-token", OTHER: "0ther", BLANK: "", TRICKY: "${OTHER}$&" };
  const build = async (declaration: unknown, harness: HarnessKind = "claude") => {
    const path = put("config/setup.json", typeof declaration === "string" ? declaration : JSON.stringify({ harnessSetup: declaration }));
    return buildHarnessSetup({ path, harness, generatedDir: GENERATED, cacheDir: join(root, "cache"), homeDir, env });
  };
  const problems = async (declaration: unknown, harness?: HarnessKind) => {
    const built = await build(declaration, harness);
    assert.ok("problems" in built, "the declaration was accepted");
    return built.problems.map((p) => `${p.item}: ${p.reason}`);
  };
  return { root, put, skill, program, build, problems };
}

test("a Harness gets every item declared, with relative paths starting from the config file's folder", async () => {
  const w = world();
  const first = w.skill("config/skills/one");
  const second = w.skill("config/skills/two");
  const notes = w.put("config/notes.md", "notes");
  const built = await w.build({ instructions: [{ path: "./notes.md" }], skills: [{ path: "./skills/one" }, { path: "skills/two" }] });
  assert.deepEqual(built, {
    setup: {
      skills: [
        { name: "one", path: first },
        { name: "two", path: second },
      ],
      agents: [],
      instructions: [{ path: notes }],
      mcpServers: [],
      secrets: [],
      generatedDir: GENERATED,
    },
    origins: new Map(),
  });
});

test("an empty declaration gets an empty setup, not none", async () => {
  const w = world();
  assert.deepEqual(await w.build({}), {
    setup: { skills: [], agents: [], instructions: [], mcpServers: [], secrets: [], generatedDir: GENERATED },
    origins: new Map(),
  });
});

test("a path may start from the home folder, and dir names a folder or file inside it", async () => {
  const w = world();
  const skill = w.skill("home/mine/nested/four");
  const notes = w.put("home/mine/CLAUDE.md", "notes");
  const built = await w.build({
    skills: [{ path: "~/mine", dir: "nested/four" }],
    instructions: [{ path: "~/mine", dir: "CLAUDE.md" }],
  });
  assert.ok("setup" in built);
  assert.equal(built.setup.skills[0].path, skill);
  assert.equal(built.setup.instructions[0].path, notes);
});

test("a Skill goes by the name in its SKILL.md, or its folder's when it gives none", async () => {
  const w = world();
  w.skill("config/folder-a", '"quoted-name"');
  w.put("config/folder-b/SKILL.md", "No frontmatter.\n\nname: not-this\n");
  w.skill("config/folder-c", "commented # mine");
  w.skill("config/folder-d", "\n  on-the-next-line");
  w.skill("config/folder-e", ">-\n  folded");
  w.skill("config/folder-f", "12");
  w.put("config/folder-g/SKILL.md", "---\ndescription: Use when: always\nname: after-bad-yaml\n---\nx");
  const built = await w.build({ skills: ["a", "b", "c", "d", "e", "f", "g"].map((name) => ({ path: `folder-${name}` })) });
  assert.ok("setup" in built, JSON.stringify(built));
  assert.deepEqual(
    built.setup.skills.map((s) => s.name),
    ["quoted-name", "folder-b", "commented", "on-the-next-line", "folded", "folder-f", "after-bad-yaml"],
  );
});

test("a declaration that can't be read is one problem naming the file", async () => {
  const w = world();
  for (const text of ["{ not json", "[]", "null", "{}", '{"harnessSetup": "setup.json"}']) {
    const problems = await w.problems(text);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /config\/setup\.json: /);
  }
  const missing = await buildHarnessSetup({
    path: join(w.root, "none.json"),
    harness: "claude",
    generatedDir: GENERATED,
    cacheDir: join(w.root, "cache"),
  });
  assert.ok("problems" in missing);
  assert.match(missing.problems[0].item, /none\.json$/);
});

test("an unknown key anywhere in the declaration is a problem", async () => {
  const w = world();
  assert.deepEqual(
    await w.problems({ shared: {}, skill: [], skills: [{ path: "x", branch: "main" }] }),
    ["harnessSetup.shared: unknown key", "harnessSetup.skill: unknown key", "harnessSetup.skills[0].branch: unknown key"],
  );
});

test("a value of the wrong shape is a problem that says what was expected", async () => {
  const w = world();
  assert.deepEqual(
    await w.problems({ plugins: {}, instructions: ["notes.md"], skills: [{}, { path: 3 }, { path: "a", dir: 1 }] }),
    [
      'harnessSetup.instructions[0]: must be an object such as { "path": "..." }',
      "harnessSetup.skills[0]: needs a source: path, github or git",
      "harnessSetup.skills[1].path: must be a non-empty string",
      "harnessSetup.skills[2].dir: must be a non-empty string",
      "harnessSetup.plugins: must be a list",
    ],
  );
});

test("a repository source that isn't pinned to a full commit SHA is a problem", async () => {
  const w = world();
  const sha = "0123456789abcdef0123456789abcdef01234567";
  assert.deepEqual(
    await w.problems({
      instructions: [{ github: "o/r", ref: sha.slice(0, 12), dir: "a.md" }],
      skills: [{ git: "https://git.test/r", ref: "main" }, { github: "o/r" }],
      plugins: [{ github: "o/r", ref: "v1.0.0" }],
    }),
    [
      "harnessSetup.instructions[0].ref: must be a full commit SHA, 40 hexadecimal characters",
      "harnessSetup.skills[0].ref: must be a full commit SHA, 40 hexadecimal characters",
      "harnessSetup.skills[1]: needs a ref: a full commit SHA",
      "harnessSetup.plugins[0].ref: must be a full commit SHA, 40 hexadecimal characters",
    ],
  );
});

test("a repository that can't be named the same from anywhere, or a dir outside it, is a problem", async () => {
  const w = world();
  const ref = "0123456789abcdef0123456789abcdef01234567";
  assert.deepEqual(
    await w.problems({
      skills: [
        { github: "https://github.com/o/r", ref },
        { git: "../r", ref },
        { git: "https://git.test/r", ref, dir: "a/../../b" },
        { github: "o/r", ref, dir: "/etc" },
      ],
    }),
    [
      "harnessSetup.skills[0].github: must be 'owner/repo'",
      "harnessSetup.skills[1].git: must be a clone URL or an absolute path",
      "harnessSetup.skills[2].dir: must be a path inside the repository",
      "harnessSetup.skills[3].dir: must be a path inside the repository",
    ],
  );
});

test("every missing folder, file and SKILL.md is reported together, by name", async () => {
  const w = world();
  w.put("config/empty/readme.txt", "x");
  w.put("config/file.md", "x");
  const at = (p: string) => join(w.root, "config", p);
  assert.deepEqual(
    await w.problems({
      skills: [{ path: "gone" }, { path: "empty" }, { path: "file.md" }],
      instructions: [{ path: "gone.md" }, { path: "empty" }],
    }),
    [
      `harnessSetup.skills[0]: folder not found: ${at("gone")}`,
      `harnessSetup.skills[1]: no SKILL.md in ${at("empty")}`,
      `harnessSetup.skills[2]: not a folder: ${at("file.md")}`,
      `harnessSetup.instructions[0]: file not found: ${at("gone.md")}`,
      `harnessSetup.instructions[1]: not a file: ${at("empty")}`,
    ],
  );
});

test("mistakes in the declaration are reported along with items that can't be found", async () => {
  const w = world();
  assert.deepEqual(
    await w.problems({ skils: [], skills: [{ path: "gone" }, { dir: "x" }, { path: "${A}" }, { path: "lost", branch: "b" }] }),
    [
      "harnessSetup.skils: unknown key",
      "harnessSetup.skills[1]: needs a source: path, github or git",
      "harnessSetup.skills[3].branch: unknown key",
      "harnessSetup.skills[2].path: ${...} works only in the values of an MCP server's 'env' and 'headers'",
      `harnessSetup.skills[0]: folder not found: ${join(w.root, "config/gone")}`,
    ],
  );
});

test("something that can't be read is a problem naming the item, not a crash", { skip: process.getuid?.() === 0 }, async () => {
  const w = world();
  chmodSync(w.put("config/secret.md", "x"), 0);
  w.skill("config/locked/inner");
  chmodSync(join(w.root, "config/locked"), 0);
  symlinkSync("loop", join(w.root, "config/loop"));
  const problems = await w.problems({ skills: [{ path: "locked/inner" }, { path: "loop" }], instructions: [{ path: "secret.md" }] });
  chmodSync(join(w.root, "config/locked"), 0o700);
  assert.equal(problems.length, 3);
  assert.match(problems[0], /^harnessSetup\.skills\[0\]: can't be read: EACCES/);
  assert.match(problems[1], /^harnessSetup\.skills\[1\]: can't be read: ELOOP/);
  assert.match(problems[2], /^harnessSetup\.instructions\[0\]: can't be read: EACCES/);
});

test("two declared items with one name are a problem", async () => {
  const w = world();
  w.skill("config/a/dup");
  w.skill("config/b/other", "Dup");
  w.put("config/notes.md", "x");
  const declaration = {
    skills: [{ path: "a/dup" }, { path: "b/other" }],
    instructions: [{ path: "notes.md" }, { path: "./notes.md" }],
  };
  assert.deepEqual(await w.problems(declaration), [
    "harnessSetup.skills[1]: a Skill named 'Dup' is already declared by harnessSetup.skills[0]",
    "harnessSetup.instructions[1]: the same file is already declared by harnessSetup.instructions[0]",
  ]);
});

test("a Skill can't take the name of a command the phone offers", async () => {
  const w = world();
  for (const name of ["clear", "compact", "model", "effort", "session", "name", "reload", "export"]) {
    w.skill(`config/${name}`);
    assert.deepEqual(await w.problems({ skills: [{ path: name }] }), [
      `harnessSetup.skills[0]: the name '${name}' is taken by a Local command`,
    ]);
  }
});

test("a Skill name that isn't a plain name is refused, since it becomes a folder", async () => {
  const w = world();
  w.skill("config/evil", "../../escape");
  assert.match((await w.problems({ skills: [{ path: "evil" }] }))[0], /harnessSetup\.skills\[0\]: .*'\.\.\/\.\.\/escape'/);
});

test("a ${NAME} outside an MCP server's env and headers values is a problem that names where it is", async () => {
  const w = world();
  w.skill("config/ok");
  assert.deepEqual(
    (await w.problems({
      skills: [{ path: "ok" }],
      instructions: [{ path: "${HOME}/x.md" }],
      mcpServers: {
          "${A}": { type: "http", url: "https://mcp.test" },
          one: { type: "stdio", command: "${B}", args: ["--key", "${TOKEN}"], env: { "${C}": "x" } },
          two: { type: "http", url: "https://${HOST}/mcp", headers: { "${D}": "x" } },
        },
    })).filter((p) => p.includes("${...}")),
    [
      "harnessSetup.instructions[0].path",
      "harnessSetup.mcpServers.${A}",
      "harnessSetup.mcpServers.one.command",
      "harnessSetup.mcpServers.one.args[1]",
      "harnessSetup.mcpServers.one.env.${C}",
      "harnessSetup.mcpServers.two.url",
      "harnessSetup.mcpServers.two.headers.${D}",
    ].map((at) => `${at}: \${...} works only in the values of an MCP server's 'env' and 'headers'`),
  );
});

test("stdio, http and sse servers are built with their program found and their secrets expanded once", async () => {
  const w = world();
  const onPath = w.program("bin/tracker");
  const beside = w.program("config/tools/local");
  const inHome = w.program("home/tools/mine");
  const built = await w.build({
      mcpServers: {
        tracker: { type: "stdio", command: "tracker", args: ["--quiet", ""], env: { KEY: "${TOKEN}", BOTH: "${TOKEN}/${OTHER}", PLAIN: "$5" } },
        local: { type: "stdio", command: "./tools/local" },
        docs: { type: "http", url: "https://mcp.test/v1", headers: { Authorization: "Bearer ${TOKEN}" } },
        mine: { type: "stdio", command: "~/tools/mine", env: { T: "${TRICKY}" } },
        old: { type: "sse", url: "http://127.0.0.1:1/sse" },
      },
  });
  assert.ok("setup" in built, JSON.stringify(built));
  assert.deepEqual(built.setup.mcpServers, [
    { name: "tracker", type: "stdio", command: onPath, args: ["--quiet", ""], env: { KEY: "s3cret-token", BOTH: "s3cret-token/0ther", PLAIN: "$5" } },
    { name: "local", type: "stdio", command: beside, args: [], env: {} },
    { name: "docs", type: "http", url: "https://mcp.test/v1", headers: { Authorization: "Bearer s3cret-token" } },
    { name: "mine", type: "stdio", command: inHome, args: [], env: { T: "${OTHER}$&" } },
    { name: "old", type: "sse", url: "http://127.0.0.1:1/sse", headers: {} },
  ]);
  assert.deepEqual(built.setup.secrets, ["s3cret-token", "0ther", "${OTHER}$&"]);
});

test("a missing or blank secret is a problem that names it and shows no secret's value", async () => {
  const w = world();
  w.program("bin/tracker");
  const problems = await w.problems({
    mcpServers: {
      tracker: { type: "stdio", command: "tracker", env: { A: "${TOKEN}${GONE}", B: "${BLANK}" } },
      docs: { type: "http", url: "https://mcp.test", headers: { Authorization: "Bearer ${LOST}" } },
    },
  });
  assert.deepEqual(problems, [
    "harnessSetup.mcpServers.tracker.env.A: GONE is not set in the connector's environment",
    "harnessSetup.mcpServers.tracker.env.B: BLANK is not set in the connector's environment",
    "harnessSetup.mcpServers.docs.headers.Authorization: LOST is not set in the connector's environment",
  ]);
});

test("a secret that can't be sent as a header is a problem that doesn't show it", async () => {
  const w = world();
  const path = w.put("config/setup.json", JSON.stringify({
    harnessSetup: { mcpServers: { docs: { type: "http", url: "https://mcp.test", headers: { Authorization: "Bearer ${TOKEN}" } } } },
  }));
  const built = await buildHarnessSetup({ path, harness: "claude", generatedDir: GENERATED, cacheDir: join(w.root, "cache"), env: { TOKEN: "s3cret\n" } });
  assert.deepEqual(built, {
    problems: [{ item: "harnessSetup.mcpServers.docs.headers.Authorization", reason: "can't be sent as a header; look for a line break or other control character" }],
  });
});

test("a server that can't work as written is a problem", async () => {
  const w = world();
  assert.deepEqual(
    await w.problems({
      mcpServers: {
        a: [],
        b: {},
        c: { type: "ws", url: "https://mcp.test" },
        d: { type: "stdio", url: "https://mcp.test" },
        e: { type: "http", url: "mcp.test", command: "x" },
        f: { type: "stdio", command: "x", args: "--quiet", env: { A: 1 } },
        g: { type: "sse", url: "https://mcp.test", headers: ["x"] },
        h: { type: "http", url: "https://mcp.test", headers: { A: "${TOKEN:-none}", B: "${}" } },
      },
    }),
    [
      "harnessSetup.mcpServers.a: must be an object",
      "harnessSetup.mcpServers.b.type: must be 'stdio', 'http' or 'sse'",
      "harnessSetup.mcpServers.c.type: must be 'stdio', 'http' or 'sse'",
      "harnessSetup.mcpServers.d.url: unknown key",
      "harnessSetup.mcpServers.d.command: must be a non-empty string",
      "harnessSetup.mcpServers.e.command: unknown key",
      "harnessSetup.mcpServers.e.url: must be an http or https URL",
      "harnessSetup.mcpServers.f.args: must be a list of strings",
      "harnessSetup.mcpServers.f.env.A: must be a string",
      "harnessSetup.mcpServers.g.headers: must be an object",
      "harnessSetup.mcpServers.h.headers.A: only the plain form ${NAME} is supported",
      "harnessSetup.mcpServers.h.headers.B: only the plain form ${NAME} is supported",
    ],
  );
});

test("a server's name can't be the connector's own, or one that Harnesses would have to rewrite", async () => {
  const w = world();
  const server = { type: "http", url: "https://mcp.test" };
  assert.deepEqual(await w.problems({ mcpServers: { "rc-agent": server, "RC-Agent": server, "my server": server } }), [
    "harnessSetup.mcpServers.rc-agent: the name 'rc-agent' is taken by the connector's own tools",
    "harnessSetup.mcpServers.RC-Agent: the name 'RC-Agent' is taken by the connector's own tools",
    "harnessSetup.mcpServers.my server: an MCP server can't be named 'my server'; use letters, digits, '-' and '_'",
  ]);
});

test("two servers with one name are a problem", async () => {
  const w = world();
  const server = { type: "http", url: "https://mcp.test" };
  assert.deepEqual(await w.problems({ mcpServers: { docs: server, Docs: server } }), [
    "harnessSetup.mcpServers.Docs: an MCP server named 'Docs' is already declared by harnessSetup.mcpServers.docs",
  ]);
  const text = '{"harnessSetup": {"mcpServers": {"docs": {"type": "http", "url": "https://a.test/{\\"x\\":1}"}, "do\\u0063s": {"type": "http", "url": "https://b.test"}}}}';
  assert.deepEqual(await w.problems(text), ["harnessSetup.mcpServers.docs: declared twice"]);
});

test("a stdio program that is absent, or can't be run, is a problem", async () => {
  const w = world();
  w.put("bin/notes", "not executable");
  w.put("bin/folder/x", "x");
  assert.deepEqual(
    await w.problems({
      mcpServers: {
        a: { type: "stdio", command: "absent" },
        b: { type: "stdio", command: "./gone" },
        c: { type: "stdio", command: "notes" },
        d: { type: "stdio", command: "folder" },
      },
    }),
    [
      "harnessSetup.mcpServers.a: program not found: absent",
      `harnessSetup.mcpServers.b: program not found: ${join(w.root, "config/gone")}`,
      "harnessSetup.mcpServers.c: program not found: notes",
      "harnessSetup.mcpServers.d: program not found: folder",
    ],
  );
});

/** Puts a plugin with the usual layout in `config/<folder>`: its manifest and one file for each path. */
function putPlugin(w: ReturnType<typeof world>, folder: string, manifest: object, files: Record<string, string> = {}): string {
  for (const [path, text] of Object.entries(files)) w.put(`config/${folder}/${path}`, text);
  return dirname(dirname(w.put(`config/${folder}/.claude-plugin/plugin.json`, manifest)));
}

const about = (name: string) => `---\nname: ${name}\ndescription: about ${name}\n---\nDo it.\n`;

test("a plugin whose manifest lists its Skills brings those, nested ones included, and not the ones left out", async () => {
  const w = world();
  const folder = putPlugin(
    w,
    "p",
    { name: "plug", skills: ["./skills/engineering/tdd", "./skills/productivity", "./skills/productivity/grill"] },
    {
      "skills/engineering/tdd/SKILL.md": about("tdd"),
      "skills/engineering/left-out/SKILL.md": about("left-out"),
      "skills/productivity/grill/SKILL.md": about("grill"),
      "skills/productivity/teach/SKILL.md": "Teach.",
      "skills/productivity/docs/README.md": "no Skill",
      "skills/top/SKILL.md": about("top"),
    },
  );
  const own = w.skill("config/own");
  for (const harness of ["claude", "copilot", "pi"] as const) {
    const built = await w.build({ skills: [{ path: "own" }], plugins: [{ path: "p" }] }, harness);
    assert.ok("setup" in built, JSON.stringify(built));
    assert.deepEqual(built.setup.skills, [
      { name: "own", path: own },
      { name: "tdd", path: join(folder, "skills/engineering/tdd"), plugin: { name: "plug", path: folder } },
      { name: "grill", path: join(folder, "skills/productivity/grill"), plugin: { name: "plug", path: folder } },
      { name: "teach", path: join(folder, "skills/productivity/teach"), plugin: { name: "plug", path: folder } },
    ]);
  }
});

test("a plugin whose manifest lists nothing brings each Skill in skills/ and each definition in agents/", async () => {
  const w = world();
  const folder = putPlugin(
    w,
    "p",
    { name: "plug", hooks: "./hooks.json", mcpServers: { own: { command: "x" } } },
    {
      "skills/one/SKILL.md": about("one"),
      "skills/deep/two/SKILL.md": about("two"),
      "agents/helper.md": about("reviewer"),
      "agents/plain.agent.md": "---\ndescription: Plain\n---\nHelp.",
      "agents/sub/nested.md": about("nested"),
      "agents/README.md": "What these are for.",
      "agents/notes.txt": "x",
    },
  );
  const built = await w.build({ plugins: [{ path: "p" }] });
  assert.ok("setup" in built, JSON.stringify(built));
  assert.deepEqual(built.setup.skills, [{ name: "one", path: join(folder, "skills/one"), plugin: { name: "plug", path: folder } }]);
  assert.deepEqual(built.setup.agents, [
    { name: "reviewer", path: join(folder, "agents/helper.md"), plugin: { name: "plug", path: folder } },
    { name: "plain", path: join(folder, "agents/plain.agent.md"), plugin: { name: "plug", path: folder } },
    { name: "sub:nested", path: join(folder, "agents/sub/nested.md"), plugin: { name: "plug", path: folder } },
  ]);
  assert.deepEqual(built.setup.mcpServers, []);
});

test("a manifest may be plugin.json at the top, and list its subagents by file or folder", async () => {
  const w = world();
  w.put("config/p/plugin.json", { name: "plug", skills: "skills", agents: ["./agents/one.md", "more"] });
  for (const path of ["agents/one.md", "agents/left-out.md", "more/two.md"]) w.put(`config/p/${path}`, about(path.replace(/.*\/|\.md/g, "")));
  w.put("config/p/skills/s/SKILL.md", about("s"));
  const built = await w.build({ plugins: [{ path: "p" }] });
  assert.ok("setup" in built, JSON.stringify(built));
  assert.deepEqual(built.setup.skills.map(({ name }) => name), ["s"]);
  assert.deepEqual(built.setup.agents.map(({ name }) => name), ["one", "two"]);
});

test("Pi, which has no subagent definitions, gets a plugin's Skills and no error, whatever its definitions are like", async () => {
  const w = world();
  putPlugin(w, "p", { name: "plug" }, { "skills/one/SKILL.md": about("one"), "agents/bad.md": "---\nname: bad\n---\nx" });
  putPlugin(w, "q", { name: "only-agents" }, { "agents/a.md": about("a") });
  const entries = { r: 3, s: ["./gone.md"], t: "../outside", u: [""] };
  for (const [name, agents] of Object.entries(entries)) putPlugin(w, name, { name, agents }, { [`skills/${name}/SKILL.md`]: about(name) });
  const built = await w.build({ plugins: ["p", "q", ...Object.keys(entries)].map((path) => ({ path })) }, "pi");
  assert.ok("setup" in built, JSON.stringify(built));
  assert.deepEqual(built.setup.skills.map(({ name }) => name), ["one", "r", "s", "t", "u"]);
  assert.deepEqual(built.setup.agents, []);
});

test("a subagent keeps the name it gives itself, spaces and all, or gets its file's name if that one couldn't be part of a path", async () => {
  const w = world();
  putPlugin(w, "p", { name: "plug" }, {
    "agents/react.md": about("Expert React Engineer"),
    "agents/quoted.md": about('"C# (.NET) café"'),
    "agents/a file.md": "---\ndescription: d\n---\nx",
    "agents/slash.md": about("CI/CD"),
    "agents/colon.md": about('"review: all"'),
    "agents/dots.md": about('".."'),
    "agents/two-lines.md": about("Expert\n  Engineer"),
    "agents/folded.md": about(">\n  Long\n  Name"),
    "agents/kept-lines.md": about("|\n  Long\n  Name"),
    "agents/quoted-lines.md": about('"Quoted\nName"'),
    "agents/number.md": about("12"),
    "agents/bad-yaml.md": "---\ndescription: Use when: always\nname: Bad\n  YAML\n---\nx",
    "agents/long.md": about("x".repeat(300)),
    "agents/My Team/lead.md": about("Team Lead"),
  });
  const built = await w.build({ plugins: [{ path: "p" }] });
  assert.ok("setup" in built, JSON.stringify(built));
  assert.deepEqual(
    built.setup.agents.map(({ name }) => name).sort(),
    ["Bad YAML", "C# (.NET) café", "Expert Engineer", "Expert React Engineer", "Long Name", "My Team:Team Lead", "Quoted Name", "a file", "colon", "dots", "kept-lines", "long", "number", "slash"],
  );
});

test("two subagents that end up with one name are a problem, however each came by it", async () => {
  const w = world();
  putPlugin(w, "p", { name: "plug" }, {
    "agents/a.md": about("Team Lead"),
    "agents/b.md": about("team lead"),
    "agents/helper.md": about("CI/CD"),
    "agents/one.md": about("Expert\n  Engineer"),
    "agents/other.md": about("helper"),
    "agents/two.md": about("Expert\n  Writer"),
    "agents/two-again.md": about(">-\n  expert\n  writer"),
    "agents/y.md": about("caf\u00e9"),
    "agents/z.md": about("cafe\u0301"),
  });
  assert.deepEqual(await w.problems({ plugins: [{ path: "p" }] }), [
    "harnessSetup.plugins[0]: a subagent named 'plug:team lead' is already declared by harnessSetup.plugins[0]",
    "harnessSetup.plugins[0]: a subagent named 'plug:helper' is already declared by harnessSetup.plugins[0]",
    "harnessSetup.plugins[0]: a subagent named 'plug:Expert Writer' is already declared by harnessSetup.plugins[0]",
    "harnessSetup.plugins[0]: a subagent named 'plug:cafe\u0301' is already declared by harnessSetup.plugins[0]",
  ]);
});

test("a plugin folder with no readable manifest is a problem that says why", async () => {
  const w = world();
  w.put("config/none/skills/one/SKILL.md", about("one"));
  w.put("config/broken/.claude-plugin/plugin.json", "{ nope");
  w.put("config/broken/plugin.json", { name: "not-read-instead" });
  w.put("config/list/plugin.json", "[]");
  w.put("config/unnamed/plugin.json", {});
  w.put("config/odd/plugin.json", { name: "../odd" });
  w.put("config/file.md", "x");
  const folders = ["none", "broken", "list", "unnamed", "odd", "gone", "file.md"];
  const problems = await w.problems({ plugins: folders.map((path) => ({ path })) });
  const expected = [
    /no plugin manifest.*\.claude-plugin\/plugin\.json.*none/,
    /broken\/\.claude-plugin\/plugin\.json can't be read/,
    /list\/plugin\.json must be a JSON object/,
    /unnamed\/plugin\.json has no 'name'/,
    /can't be named '\.\.\/odd'/,
    /folder not found/,
    /not a folder/,
  ];
  assert.equal(problems.length, expected.length, problems.join("\n"));
  for (const [index, reason] of expected.entries()) {
    assert.ok(problems[index].startsWith(`harnessSetup.plugins[${index}]: `), problems[index]);
    assert.match(problems[index], reason);
  }
});

test("everything a plugin's manifest names has to be there, inside its folder, and every problem is listed", async () => {
  const w = world();
  w.skill("config/outside");
  putPlugin(
    w,
    "p",
    { name: "plug", skills: ["./gone", "../outside", "./empty", "./clear", "/etc"], agents: ["./gone.md", "./plain.md", "./silent.md"] },
    { "empty/README.md": "x", "clear/SKILL.md": about("clear"), "plain.md": "x", "silent.md": "---\nname: silent\n---\nx" },
  );
  putPlugin(w, "q", { name: "other", skills: { a: 1 }, agents: [3] });
  putPlugin(w, "r", { name: "nothing" }, { "SKILL.md": about("root") });
  const problems = await w.problems({ plugins: [{ path: "p" }, { path: "q" }, { path: "r" }] });
  const expected = [
    /\[0\]: 'skills'.*'\.\/gone'/,
    /\[0\]: 'skills'.*'\.\.\/outside'.*outside the plugin/,
    /\[0\]: .*no SKILL\.md in .*empty/,
    /\[0\]: .*'\/etc'.*outside the plugin/,
    /\[0\]: 'agents'.*'\.\/gone\.md'/,
    /\[0\]: the name 'clear' is taken/,
    /\[0\]: .*plain\.md.*description/,
    /\[0\]: .*silent\.md.*description/,
    /\[1\]: 'skills' in .* must be a path or a list of paths/,
    /\[1\]: 'agents' in .* must be a path or a list of paths/,
    /\[2\]: .*no Skills or subagents/,
  ];
  assert.equal(problems.length, expected.length, problems.join("\n"));
  for (const reason of expected) assert.ok(problems.some((problem) => reason.test(problem)), `${reason} in\n${problems.join("\n")}`);
});

test("a name used twice is a problem: for a plugin's Skill and any other, for two plugins, and for two of a plugin's subagents", async () => {
  const w = world();
  w.skill("config/one");
  putPlugin(w, "p", { name: "plug" }, { "skills/x/SKILL.md": about("One"), "agents/a.md": about("dup"), "agents/b.md": about("dup") });
  putPlugin(w, "q", { name: "Plug" }, { "skills/y/SKILL.md": about("y") });
  assert.deepEqual(await w.problems({ skills: [{ path: "one" }], plugins: [{ path: "p" }, { path: "q" }] }), [
    "harnessSetup.plugins[0]: a Skill named 'One' is already declared by harnessSetup.skills[0]",
    "harnessSetup.plugins[0]: a subagent named 'plug:dup' is already declared by harnessSetup.plugins[0]",
    "harnessSetup.plugins[1]: a plugin named 'Plug' is already declared by harnessSetup.plugins[0]",
  ]);
});

test("a secret is masked wherever it turns up, a longer one before one it contains", async () => {
  assert.equal(maskSecrets(["abc", "abcdef"], "Bearer abcdef, abc and a.c"), "Bearer ***, *** and a.c");
});

test("built-in Skills and MCP servers are given as declared, and are true or false", async () => {
  const w = world();
  for (const harness of ["claude", "copilot", "pi"] as const) {
    for (const [declaration, expected] of [
      [{}, [undefined, undefined]],
      [{ builtInSkills: false, builtInMcpServers: true }, [false, true]],
      [{ builtInSkills: true, builtInMcpServers: false }, [true, false]],
    ] as const) {
      const built = await w.build(declaration, harness);
      assert.ok("setup" in built, JSON.stringify(built));
      assert.deepEqual([built.setup.builtInSkills, built.setup.builtInMcpServers], expected);
    }
  }
  assert.deepEqual(await w.problems({ builtInSkills: "yes", builtInMcpServers: 1 }), [
    "harnessSetup.builtInSkills: must be true or false",
    "harnessSetup.builtInMcpServers: must be true or false",
  ]);
});
