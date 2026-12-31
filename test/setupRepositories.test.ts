import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { buildHarnessSetup, type BuildInput } from "../src/harnessSetup.ts";
import type { HarnessKind } from "../src/harness/types.ts";
import { putFile } from "./files.ts";

const GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

/** A throwaway machine where github.com is a local folder. */
function machine(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "crc-repos-")));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const put = (path: string, content: string | object) => putFile(join(root, path), content);
  const gitconfig = (extra = "") =>
    put("home/.gitconfig", `[user]\nname = t\nemail = t@test\n[url "${root}/hub/"]\ninsteadOf = https://github.com/\n${extra}`);
  gitconfig();
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: join(root, "home"), GIT_CONFIG_NOSYSTEM: "1" };
  const git = (repo: string, ...args: string[]) =>
    execFileSync(GIT, args, { cwd: repo, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  /** Commits `files` to a repository, creating it if needed, and returns where it is and the commit. */
  const commit = (name: string, files: Record<string, string>) => {
    const repo = join(root, name);
    if (!existsSync(repo)) {
      mkdirSync(repo, { recursive: true });
      git(repo, "init", "--quiet");
    }
    for (const [path, text] of Object.entries(files)) put(join(name, path), text);
    git(repo, "add", "-A");
    git(repo, "commit", "--quiet", "-m", "x");
    return { repo, sha: git(repo, "rev-parse", "HEAD") };
  };
  const input = (declaration: unknown, harness: HarnessKind = "claude"): BuildInput => ({
    path: put(`config/${harness}.json`, JSON.stringify({ harnessSetup: declaration })),
    harness,
    generatedDir: join(root, "generated", harness),
    cacheDir: join(root, "cache"),
    env,
  });
  const build = async (declaration: unknown, more: Partial<BuildInput> = {}) => {
    const built = await buildHarnessSetup({ ...input(declaration, more.harness), ...more });
    assert.ok("setup" in built, JSON.stringify(built));
    return built.setup;
  };
  const problems = async (declaration: unknown, more: Partial<BuildInput> = {}) => {
    const built = await buildHarnessSetup({ ...input(declaration, more.harness), ...more });
    assert.ok("problems" in built, "the declaration was accepted");
    return built.problems.map((p) => `${p.item}: ${p.reason}`);
  };
  /** Puts a program named `git` ahead of the real one, which it can run as "$GIT". */
  const wrapGit = (script: string) => {
    chmodSync(put("bin/git", `#!/bin/sh\nGIT='${GIT}'\n${script}\n`), 0o755);
    env.PATH = `${join(root, "bin")}:${process.env.PATH}`;
  };
  return { root, put, gitconfig, env, git, commit, input, build, problems, wrapGit };
}

const SKILL = (name: string, body = "Do it.") => `---\nname: ${name}\ndescription: d\n---\n${body}\n`;
const ABSENT = "0123456789abcdef0123456789abcdef01234567";

test("Skills and instruction files come from the pinned commit of a github or git source", async (t) => {
  const m = machine(t);
  const hub = m.commit("hub/owner/tools.git", { "skills/tidy/SKILL.md": SKILL("tidy", "PINNED"), "notes/A.md": "A PINNED" });
  m.commit("hub/owner/tools.git", { "skills/tidy/SKILL.md": SKILL("tidy", "LATER"), "notes/A.md": "A LATER" });
  const own = m.commit("own/solo", { "SKILL.md": "Unnamed.", "B.md": "B" });
  const setup = await m.build({
    skills: [{ github: "owner/tools", ref: hub.sha, dir: "skills/tidy" }, { git: own.repo, ref: own.sha }],
    instructions: [{ github: "owner/tools", ref: hub.sha.toUpperCase(), dir: "notes/A.md" }, { git: `file://${own.repo}`, ref: own.sha, dir: "B.md" }],
  });
  assert.deepEqual(setup.skills.map((s) => s.name), ["tidy", "solo"]);
  assert.match(readFileSync(join(setup.skills[0].path, "SKILL.md"), "utf8"), /PINNED/);
  assert.deepEqual(setup.instructions.map((i) => readFileSync(i.path, "utf8")), ["A PINNED", "B"]);
});

test("a plugin comes from every kind of source, and each of its items says which repository it is from", async (t) => {
  const m = machine(t);
  const manifest = (name: string) => JSON.stringify({ name, skills: ["./deep/er/s"], agents: ["./a.md"] });
  const files = (name: string, at = "") => ({
    [`${at}.claude-plugin/plugin.json`]: manifest(name),
    [`${at}deep/er/s/SKILL.md`]: SKILL(`${name}-skill`, "PINNED"),
    [`${at}a.md`]: SKILL("helper"),
  });
  const hub = m.commit("hub/owner/tools.git", files("hub", "plugins/one/"));
  m.commit("hub/owner/tools.git", { "plugins/one/deep/er/s/SKILL.md": SKILL("later") });
  const own = m.commit("own/solo", files("solo"));
  for (const [path, text] of Object.entries(files("local"))) m.put(`config/here/inner/${path}`, text);
  const built = await buildHarnessSetup(
    m.input({ plugins: [{ github: "owner/tools", ref: hub.sha, dir: "plugins/one" }, { git: own.repo, ref: own.sha }, { path: "here", dir: "inner" }] }),
  );
  assert.ok("setup" in built, JSON.stringify(built));
  const { skills, agents } = built.setup;
  assert.deepEqual(skills.map(({ name, plugin }) => [name, plugin?.name]), [["hub-skill", "hub"], ["solo-skill", "solo"], ["local-skill", "local"]]);
  assert.match(readFileSync(join(skills[0].path, "SKILL.md"), "utf8"), /PINNED/);
  assert.deepEqual([...skills, ...agents].map(({ path }) => built.origins.get(path)), [
    `plugins/one/deep/er/s in https://github.com/owner/tools.git at ${hub.sha}`,
    `deep/er/s in ${own.repo} at ${own.sha}`,
    undefined,
    `plugins/one/a.md in https://github.com/owner/tools.git at ${hub.sha}`,
    `a.md in ${own.repo} at ${own.sha}`,
    undefined,
  ]);
});

test("a plugin with a link that leaves its repository is refused", async (t) => {
  const m = machine(t);
  m.put("outside/SKILL.md", SKILL("stolen"));
  const { repo } = m.commit("own/plug", { "plugin.json": JSON.stringify({ name: "plug" }), "skills/ok/SKILL.md": SKILL("ok") });
  symlinkSync(join(m.root, "outside"), join(repo, "skills", "stolen"));
  const { sha } = m.commit("own/plug", {});
  assert.deepEqual(await m.problems({ plugins: [{ git: repo, ref: sha }] }), [
    "harnessSetup.plugins[0]: 'skills/stolen' is a link that leaves the repository",
  ]);
});

test("a failed fetch, a commit that isn't there and a missing dir are all reported, by item", async (t) => {
  const m = machine(t);
  const { repo, sha } = m.commit("own/tools", { "tidy/SKILL.md": SKILL("tidy") });
  const tree = m.git(repo, "rev-parse", "HEAD^{tree}");
  const problems = await m.problems({
    skills: [
      { git: join(m.root, "nowhere"), ref: sha },
      { git: repo, ref: ABSENT },
      { git: repo, ref: sha, dir: "gone" },
      { git: repo, ref: tree },
      { git: repo, ref: sha, dir: "tidy/SKILL.md" },
    ],
    instructions: [{ git: repo, ref: sha, dir: "tidy" }],
  });
  assert.equal(problems.length, 6);
  assert.match(problems[0], /^harnessSetup\.skills\[0\]: git fetch failed: .*nowhere/);
  assert.equal(problems[1], `harnessSetup.skills[1]: no commit ${ABSENT} in ${repo}`);
  assert.equal(problems[2], `harnessSetup.skills[2]: no 'gone' in ${repo} at ${sha}`);
  assert.equal(problems[3], `harnessSetup.skills[3]: no commit ${tree} in ${repo}`);
  assert.match(problems[4], /^harnessSetup\.skills\[4\]: not a folder: /);
  assert.match(problems[5], /^harnessSetup\.instructions\[0\]: not a file: /);
});

test("an item that a link takes out of its repository is refused by name, and links that stay inside work", async (t) => {
  const m = machine(t);
  const secret = m.put("outside/SKILL.md", SKILL("stolen"));
  const outside = dirname(secret);
  const { repo } = m.commit("own/tools", { "shared/SKILL.md": SKILL("tidy"), "shared/notes.md": "NOTES", "folder/SKILL.md": SKILL("folder"), "deep/SKILL.md": SKILL("deep"), "inside/SKILL.md": SKILL("inside") });
  const link = (at: string, target: string) => {
    mkdirSync(dirname(join(repo, at)), { recursive: true });
    symlinkSync(target, join(repo, at));
  };
  link("absolute", outside);
  link("relative", "../../outside");
  link("notes.md", secret);
  link("folder/data", join(outside, "SKILL.md"));
  link("folder-two/SKILL.md", "../folder/data");
  link("jump", "../..");
  link("deep/a", "../jump/outside");
  link("later/SKILL.md", "../shared/SKILL.md");
  link("later/soon", join(m.root, "not-there-yet"));
  link("inside/notes.md", "../shared/notes.md");
  link("inside/loop", ".");
  link("inside/dangling", "nowhere");
  link("inside/circle", "circle");
  link("linked", "shared");
  const { sha } = m.commit("own/tools", {});
  const from = (dir: string) => ({ git: repo, ref: sha, dir });

  const good = await m.build({ skills: [from("inside"), from("linked")], instructions: [from("inside/notes.md")] });
  assert.deepEqual(good.skills.map((s) => s.name), ["inside", "tidy"]);
  assert.equal(readFileSync(good.instructions[0].path, "utf8"), "NOTES");

  const skills = ["absolute", "relative", "folder", "folder-two", "deep", "later"];
  const problems = await m.problems({ skills: skills.map(from), instructions: [from("notes.md")] });
  assert.deepEqual(problems, [
    ...["absolute", "relative", "folder/data", "folder-two/SKILL.md", "deep/a", "later/soon"].map(
      (at, index) => `harnessSetup.skills[${index}]: '${at}' is a link that leaves the repository`,
    ),
    "harnessSetup.instructions[0]: 'notes.md' is a link that leaves the repository",
  ]);

  const local = await m.build({ skills: [{ path: join(repo, "folder") }] });
  assert.equal(local.skills[0].name, "folder");
});

test("a machine without git is told so", async (t) => {
  const m = machine(t);
  assert.deepEqual(await m.problems({ skills: [{ github: "o/r", ref: ABSENT }] }, { env: { PATH: join(m.root, "bin") } }), [
    "harnessSetup.skills[0]: git was not found on this machine",
  ]);
});

test("a credential in a clone URL is left out of the reason", async (t) => {
  const m = machine(t);
  m.wrapGit(`[ "$5" = fetch ] && { echo "fatal: unable to access 'https://me:hunter2@git.test/r/'" >&2; exit 128; }; exec "$GIT" "$@"`);
  assert.deepEqual(await m.problems({ skills: [{ git: "https://me:hunter2@git.test/r", ref: ABSENT }] }), [
    "harnessSetup.skills[0]: git fetch failed: fatal: unable to access 'https://git.test/r/'",
  ]);
});

test("a commit is still found on a server that won't serve one by its SHA", async (t) => {
  const m = machine(t);
  const { repo, sha } = m.commit("own/tools", { "tidy/SKILL.md": SKILL("tidy", "PINNED") });
  m.commit("own/tools", { "tidy/SKILL.md": SKILL("tidy", "LATER") });
  m.gitconfig("[protocol]\nversion = 0\n");
  const setup = await m.build({ skills: [{ git: `file://${repo}`, ref: sha, dir: "tidy" }] });
  assert.match(readFileSync(join(setup.skills[0].path, "SKILL.md"), "utf8"), /PINNED/);
  assert.deepEqual(await m.problems({ skills: [{ git: `file://${repo}`, ref: ABSENT }] }), [
    `harnessSetup.skills[0]: no commit ${ABSENT} in file://${repo}`,
  ]);
});

test("git can't prompt, and isn't misled by a git command the connector runs inside", async (t) => {
  const m = machine(t);
  const { repo, sha } = m.commit("own/tools", { "SKILL.md": SKILL("tidy") });
  Object.assign(m.env, { GIT_DIR: join(m.root, "other"), GIT_ASKPASS: "ask", SSH_ASKPASS: "ask" });
  m.wrapGit(
    `echo "$GIT_TERMINAL_PROMPT|$GIT_ASKPASS|$SSH_ASKPASS|$SSH_ASKPASS_REQUIRE|$(cat)" >> "${m.root}/seen"\n` +
      `(: < /dev/tty) 2>/dev/null && echo terminal >> "${m.root}/seen"\nexec "$GIT" "$@"`,
  );
  await m.build({ skills: [{ git: repo, ref: sha }] });
  assert.deepEqual([...new Set(readFileSync(join(m.root, "seen"), "utf8").trim().split("\n"))], ["0|||never|"]);
});

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// Kept from before any test mocks the clock.
const realSetTimeout = setTimeout;

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + 20_000;
  while (!condition()) {
    assert.ok(performance.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((resolve) => realSetTimeout(resolve, 20));
  }
}

test("a fetch that hangs is stopped at its time limit, along with whatever git started", async (t) => {
  const m = machine(t);
  m.wrapGit(`[ "$5" = fetch ] && { sleep 60 >/dev/null 2>&1 & echo $! > "${m.root}/helper"; wait; }; exec "$GIT" "$@"`);
  // The limit covers the git commands before the fetch too, and on a busy machine they could use it all up.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let stopped = false;
  const problems = m
    .problems({ skills: [{ github: "o/r", ref: ABSENT }, { github: "o/r", ref: ABSENT, dir: "x" }] }, { fetchTimeoutMs: 1500 })
    .finally(() => (stopped = true));
  const helperFile = join(m.root, "helper");
  await until(() => existsSync(helperFile) && readFileSync(helperFile, "utf8").endsWith("\n"), "the fetch to hang");
  const helper = Number(readFileSync(helperFile, "utf8"));
  t.mock.timers.tick(1499);
  await new Promise((resolve) => realSetTimeout(resolve, 100));
  assert.ok(!stopped && isAlive(helper), "stopped before its time limit");
  t.mock.timers.tick(1);
  assert.deepEqual(await problems, [
    "harnessSetup.skills[0]: git was stopped after 1.5s without finishing",
    "harnessSetup.skills[1]: git was stopped after 1.5s without finishing",
  ]);
  await until(() => !isAlive(helper), "git's helper to end");
});

test("a copy already on the machine is used by every config and Harness without running git", async (t) => {
  const m = machine(t);
  const { repo, sha } = m.commit("own/tools", { "tidy/SKILL.md": SKILL("tidy"), "N.md": "N" });
  const first = await m.build({ skills: [{ git: repo, ref: sha, dir: "tidy" }] });
  rmSync(repo, { recursive: true });
  m.wrapGit("exit 1");
  for (const harness of ["claude", "copilot", "pi"] as const) {
    const again = await m.build(
      { skills: [{ git: repo, ref: sha, dir: "tidy" }], instructions: [{ git: repo, ref: sha, dir: "N.md" }] },
      { harness },
    );
    assert.deepEqual(again.skills, first.skills);
  }
  await m.build({});
  assert.ok(existsSync(first.skills[0].path), "an entry nothing declares any more was deleted");
});

test("only the starting Harness's repositories are fetched", async (t) => {
  const m = machine(t);
  m.wrapGit(`touch "${m.root}/ran"; exit 1`);
  await m.build({});
  assert.equal(existsSync(join(m.root, "ran")), false);
});

const HANG_AFTER_CHECKOUT = (root: string) =>
  `[ "$5" = checkout ] || exec "$GIT" "$@"\n"$GIT" "$@"; rm -f tidy/B.md; echo $$ > "${root}/pid"; sleep 60`;

for (const signal of ["SIGKILL", "SIGTERM"] as const) {
  test(`a download cut short by ${signal} is never used, and is fetched again on the next start`, async (t) => {
    const m = machine(t);
    const { repo, sha } = m.commit("own/tools", { "tidy/SKILL.md": SKILL("tidy"), "tidy/B.md": "B" });
    const declaration = { skills: [{ git: repo, ref: sha, dir: "tidy" }] };
    const path = m.env.PATH;
    m.wrapGit(HANG_AFTER_CHECKOUT(m.root));
    const script = m.put(
      "start.mjs",
      `import { buildHarnessSetup } from ${JSON.stringify(new URL("../src/harnessSetup.ts", import.meta.url).href)};\n` +
        `await buildHarnessSetup(${JSON.stringify(m.input(declaration))});\n`,
    );
    const connector = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), script], { stdio: "ignore" });
    const exited = new Promise((resolve) => connector.on("exit", (_code, by) => resolve(by)));
    const pidFile = join(m.root, "pid");
    let git = 0;
    try {
      await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n"), "the checkout");
      git = Number(readFileSync(pidFile, "utf8"));
      connector.kill(signal);
      assert.equal(await exited, signal);
      if (signal === "SIGTERM") await until(() => !isAlive(git), "git to end with the connector");
    } finally {
      connector.kill("SIGKILL");
      if (git && isAlive(git)) process.kill(-git, "SIGKILL");
    }

    m.env.PATH = path;
    const setup = await m.build(declaration);
    assert.equal(readFileSync(join(setup.skills[0].path, "B.md"), "utf8"), "B");
  });
}

test("two connectors fetching the same commit at once both get a good copy", async (t) => {
  const m = machine(t);
  const { repo, sha } = m.commit("own/tools", { "tidy/SKILL.md": SKILL("tidy"), "tidy/B.md": "B" });
  // Each waits for the other's checkout, so that both are ready to publish.
  m.wrapGit(
    `"$GIT" "$@" || exit\n[ "$5" = checkout ] || exit 0\nmkdir -p "${m.root}/ready"; touch "${m.root}/ready/$$"\n` +
      `while [ "$(ls "${m.root}/ready" | wc -l)" -lt 2 ]; do sleep 0.05; done`,
  );
  const declaration = { skills: [{ git: repo, ref: sha, dir: "tidy" }] };
  const [one, two] = await Promise.all([m.build(declaration, { fetchTimeoutMs: 20_000 }), m.build(declaration, { fetchTimeoutMs: 20_000 })]);
  assert.deepEqual(one, two);
  assert.equal(readFileSync(join(one.skills[0].path, "B.md"), "utf8"), "B");
});
